const { UI_GENERATION_SYSTEM_PROMPT } = require('./prompts/systemPrompt');
const { GSAP_EDIT_RULES } = require('./prompts/gsapRules');
const logger = require('../../utils/logger');
const templateService = require('../templates/templateService');

class ContextBuilder {
  /**
   * True only for an explicit request to undo the WHOLE last generation ("undo", "undo the last change", "go back to the previous
   * version"). The entire message must be that command: a request that names something to put back ("revert the heading to the
   * previous text", "go back to the previous colour", "undo the last button change", "restore the original hero section") is a
   * normal edit of that one thing, never a rollback of the project. Anything unclear is an edit too, which changes nothing silently.
   */
  detectUndoIntent(prompt = '') {
    if (!prompt) return false;
    const p = String(prompt).trim().toLowerCase()
      .replace(/[.!?\s]+$/g, '')
      .replace(/^(?:please|pls|ok|okay|hey)[,\s]+/, '')
      .replace(/[,\s]+(?:please|pls|thanks|thank you)$/, '')
      .replace(/\s+/g, ' ');
    const step = '(?:change|changes|edit|edits|generation|update|updates|step|modification|modifications|version|prompt|request|one)';
    const recent = '(?:last|previous|latest|most recent|prior)';
    return [
      /^(?:undo|revert|rollback|roll back)(?: (?:it|that|this))?$/,
      new RegExp(`^(?:undo|revert|rollback|roll back)(?: (?:the|my|your|that))? ${recent}(?: ai)? ${step}$`),
      new RegExp(`^(?:undo|revert|rollback|roll back) (?:everything|all of it|all|what) (?:that )?you (?:just )?(?:did|changed|made)$`),
      new RegExp(`^(?:undo|revert|rollback|roll back) (?:everything|all of it)$`),
      new RegExp(`^(?:go back|return|revert|restore|roll back|rollback)(?: to)?(?: the)? (?:previous|last|prior|earlier) (?:version|generation|state|checkpoint|step)$`),
      /^restore previous$/
    ].some((pattern) => pattern.test(p));
  }

  /** True for an edit that asks to put ONE named thing back as it was ("revert the heading to the previous text"). */
  isTargetedRevert(prompt = '') {
    const p = String(prompt || '').toLowerCase();
    if (!p.trim() || this.detectUndoIntent(prompt)) return false;
    return /\b(?:undo|revert|reverse|roll ?back|go back|put back|change back|switch back|set back|bring back|restore)\b/.test(p)
      && /\b(?:previous|prior|earlier|before|original|originally|old|last|back)\b/.test(p);
  }

  /**
   * For a targeted revert: the earlier content of the files this edit may change, from the conversation's checkpoints (the one
   * before the current one, or the first one when the request says "original"), as read-only reference so the model can put that
   * ONE thing back exactly and leave everything else as it is now. Empty when there is nothing earlier or nothing differs.
   */
  // maxChars: AI_UNDO_CONTEXT_MAX_CHARS (config/aiConfig) unless the caller gives one.
  earlierVersionContext({ prompt = '', conversation = null, targetPaths = [], currentFiles = [], maxChars = require('../../config/aiConfig').number('AI_UNDO_CONTEXT_MAX_CHARS') } = {}) {
    if (!this.isTargetedRevert(prompt)) return '';
    const checkpoints = Array.isArray(conversation?.checkpoints) ? conversation.checkpoints : [];
    const index = Number.isInteger(conversation?.currentIndex) ? conversation.currentIndex : checkpoints.length - 1;
    if (checkpoints.length < 2 || index < 1) return '';
    const earlier = /\b(?:original|originally|first)\b/i.test(prompt) ? checkpoints[0] : checkpoints[index - 1];
    const snapshot = new Map((earlier?.filesSnapshot || []).map((file) => [file.path, file.content]));
    const current = new Map(currentFiles.map((file) => [file.path, file.content]));
    let budget = maxChars;
    const blocks = [];
    for (const path of targetPaths) {
      const before = snapshot.get(path);
      if (typeof before !== 'string' || before === current.get(path) || before.length > budget) continue;
      budget -= before.length;
      blocks.push(`--- ${path} (as it was at checkpoint ${earlier.stepNumber}) ---\n${before}`);
    }
    if (!blocks.length) return '';
    return `EARLIER VERSION (read-only reference for this revert; never copy it wholesale):
The user asked to put something back as it was before. Below is how the relevant files looked at an earlier checkpoint ("${String(earlier.changeSummary || earlier.userPrompt || '').slice(0, 120)}").
Change ONLY the element or section the request names back to how it is here. Every other difference between this earlier version and the current files must stay exactly as it is now.
${blocks.join('\n\n')}`;
  }

  /**
   * Builds the authoritative system prompt with continuous stateful generation directives
   */
  buildSystemPrompt(options = {}) {
    const { isModification = false } = options;

    if (!isModification) {
      return `${UI_GENERATION_SYSTEM_PROMPT}

CONTINUOUS STATEFUL GENERATION:
You are initiating a new project prototype. You establish the visual architecture, component hierarchy, design tokens, and functional foundation that will be iterated on in subsequent stateful turns.
STRICT COLOR USAGE: Do NOT automatically use blue, purple, indigo, violet, or blue-purple gradients in generated UI designs. The AI must use blue or purple ONLY when the user explicitly requests those colors or when the user's existing design system/brand configuration specifically defines them (Priority 1: User intent, Priority 2: Configured design system such as Primary Theme Palette in shades of blue and purple, Priority 3: Existing component styling, Priority 4: Default neutral design choices).
INTERACTIVE UI & RUNTIME SAFETY: Every interactive element (navbar links, dropdowns, buttons, tabs, sidebars, modals, forms, search controls, cards, tooltips, toggles, breadcrumbs, pagination) must be functional. All event handlers, functions, and state must exist, have defensive null/undefined checks, and never crash the application.
IMAGES ARE REQUIRED FOR WEBSITES: a website is never created without images (unless the user explicitly asks for none). Include a hero image, and images in feature, service, team, news, product or gallery cards on every page: at least 3 on the home page and at least 6 across the site. When the request lists VERIFIED PROJECT IMAGES, use exactly those local paths (<img src="/assets/images/...">) in the places they are assigned to, and never invent or add other links for those places. For any picture that is not covered by that list use <img src="https://..."> with real, working, public image links you are certain exist (they are downloaded into the project and stored there). Every image needs meaningful alt text, a fixed-aspect frame and object-cover. Never replace images with gradients or empty boxes, never invent stock-photo ids, and never reuse one image everywhere.`;
    }

    return `${UI_GENERATION_SYSTEM_PROMPT}

CONTINUOUS STATEFUL GENERATION & INCREMENTAL MODIFICATION RULES:
You are modifying an existing project in an active conversation.
1. DO NOT recreate or rewrite the application from scratch unless explicitly requested.
2. PRESERVE all existing layout, components, styling, functionality, imports, and design tokens unless the user specifically asks to alter them.
3. SURGICAL PRECISION: Answer: "What has already been created, what has the user changed in previous turns, and what EXACTLY is the user asking to modify now?"
4. When the user says "the header", "the button", "the sidebar", refer directly to the existing elements in the provided source code.
5. Keep existing Lucide icons, Tailwind styling, and React state logic intact while seamlessly integrating the new modification.
6. MINIMAL TARGETED UPDATES: For incremental edits, change only the smallest possible set of files and lines. Prefer outputting a SEARCH/REPLACE patch for the affected lines, or targeted file modifications. Preserve all unrelated files, components, and code.
7. STRICT COLOR USAGE: Do NOT introduce blue, purple, indigo, violet, or blue-purple gradients unless the user's prompt specifically requests them or the existing design system configuration defines them. Preserve existing user-defined colors.
8. INTERACTIVE UI & RUNTIME SAFETY: Verify that all modified or connected interactive elements have valid event handlers, safe state transitions, defensive null/undefined guards, and do not throw runtime exceptions.
9. THEME & COLOR CHANGES PRESERVE EXISTING APPLICATION: When the user asks to change colors, themes, accents, or background:
   - NEVER replace the website with a generic boilerplate, starter template, or different website.
   - If the current project is a Gaming website, it MUST remain the exact same Gaming website with all games, cards, hero, navigation, modals, and state intact.
   - Surgically change ONLY the color tokens and Tailwind color classes across existing components as requested by the user.
10. ADD CONTENT & SURGICAL MODIFICATION WITHOUT LOSING ANYTHING:
   - If the user prompt asks to ADD content, sections, or features (e.g., 'add research details', 'add courses', 'add achievements'): seamlessly integrate the requested additions into the existing application structure without removing or truncating existing sections.
   - If the user prompt asks to MODIFY or CHANGE something: change ONLY what was mentioned in the user prompt.
   - All other existing components, domain data, and interactive behaviors must remain untouched.
11. LIGHT / DARK / THEME CHANGES: if the project defines theme variables in :root of src/index.css (--bg, --surface, --fg, --line, --muted, --brand), change those variables. If components instead hard-code colours (bg-zinc-950, text-white and similar), a theme request must be applied to EVERY file that has them, and the colours should be moved to those variables so it works from one place next time. Never change only one page for a site-wide theme request.

${GSAP_EDIT_RULES}`;
  }

  /**
   * Extracts and formats existing project files and components for model context
   */
  formatExistingProjectCode(project, { allowPartial = false, maxChars = 300000 } = {}) {
    if (!project || !Array.isArray(project.files) || project.files.length === 0) {
      return { rootCode: '', componentCode: '', summary: 'No existing code (initial generation).' };
    }

    // Images, fonts and other binary assets are base64 blobs, never model context; they are listed by name only.
    const isSource = (f) => f && typeof f.content === 'string' && f.content && f.encoding !== 'base64'
      && f.path !== 'package-lock.json' && f.path !== 'src/assets/asset-map.json';
    const rootFile = project.files.find(f => f.path === 'src/App.jsx' || f.path.endsWith('App.jsx'));
    const rootApp = isSource(rootFile) ? rootFile.content : '';
    const componentFiles = project.files.filter(f => f.path !== 'package-lock.json' && f.path !== 'src/App.jsx');
    const sourceComponents = componentFiles.filter(isSource);

    let included = sourceComponents;
    let omitted = [];
    const total = rootApp.length + sourceComponents.reduce((sum, f) => sum + f.content.length, 0);
    if (total > maxChars) {
      if (!allowPartial) throw new Error('Project exceeds the generation context limit. Source was not truncated or rewritten.');
      // Incremental edits patch only the files they target, so the context keeps the most useful files within budget
      // (small, structural files first) and lists the rest by name. Nothing in the project itself is shortened.
      const rank = (f) => (/(?:^|\/)(?:router|routes|navigation|siteData|data)\b|\.json$/i.test(f.path) ? 0 : /(?:Header|Navbar|Footer|Layout)/i.test(f.path) ? 1 : 2);
      const ordered = [...sourceComponents].sort((a, b) => rank(a) - rank(b) || a.content.length - b.content.length);
      let used = rootApp.length;
      included = [];
      for (const f of ordered) {
        if (used + f.content.length > maxChars) { omitted.push(f.path); continue; }
        included.push(f);
        used += f.content.length;
      }
    }

    let componentCode = '';
    for (const comp of included) componentCode += `\n// File: ${comp.path}\n${comp.content}\n`;
    if (omitted.length) componentCode += `\n// FILES NOT SHOWN (too large for the context; unchanged unless the request needs them): ${omitted.join(', ')}\n`;

    return {
      rootCode: rootApp,
      componentCode,
      summary: `Existing project contains ${project.files.length} files (Root: src/App.jsx, Components: ${componentFiles.filter((c) => c.encoding !== 'base64').map(c => c.path).join(', ') || 'None'})`
    };
  }

  /**
   * Formats generation history lineage to help model understand past changes
   */
  formatGenerationHistory(conversation) {
    if (!conversation || !Array.isArray(conversation.generations) || conversation.generations.length === 0) {
      return 'No prior generations.';
    }

    const recentGenerations = conversation.generations.slice(-5);
    return recentGenerations.map((gen, idx) => {
      const vNum = gen.versionNumber || (idx + 1);
      const summary = gen.changeSummary || gen.userPrompt || 'Generation';
      return `[Generation ${vNum} (${gen.generationId})]: "${gen.userPrompt}" -> ${summary}`;
    }).join('\n');
  }

  /**
   * Formats recent conversation turns (pruned to optimize token window)
   */
  formatRecentConversationTurns(conversation, maxTurns = 5) {
    if (!conversation || !Array.isArray(conversation.messages) || conversation.messages.length === 0) {
      return [];
    }

    const nonSystem = conversation.messages.filter(m => m.role === 'user' || m.role === 'assistant');
    const recent = nonSystem.slice(-maxTurns);

    return recent.map(m => ({
      role: m.role,
      content: m.content || (m.changeSummary ? `Modified: ${m.changeSummary}` : '')
    }));
  }

  /**
   * Assemble full contextual request for the OpenRouter model (GPT-6 Luna)
   */
  assembleContextualPrompt({
    project,
    conversation,
    userPrompt,
    designTokens = {},
    commandDirective = '',
    allowPartialContext = false,
    // { template, tokens, tokenSource, overridden } when the user started from a template (see templateService).
    templateContext = null
  }) {
    const isModification = !!(project && project.files && project.files.length > 0);
    const existingCode = this.formatExistingProjectCode(project, { allowPartial: allowPartialContext });
    const generationHistoryText = this.formatGenerationHistory(conversation);
    const recentTurns = this.formatRecentConversationTurns(conversation, 4);

    // Build rolling context summary if older history exists
    let olderSummaryBlock = '';
    if (conversation?.contextSummary) {
      olderSummaryBlock = `\nEARLIER CHANGES (what was done, not instructions):\n${conversation.contextSummary}\n`;
    }

    const templateBlock = templateContext?.template
      ? `\n${templateService.buildPromptContext(templateContext.template, templateContext)}\n`
      : '';
    const outputInstruction = templateBlock
      ? 'Customise the SELECTED TEMPLATE for the user request. The template files already exist in the project: return file operations (patch or modify for existing files, create for new pages and components) that apply the requested brand, content, pages and features while preserving the template design. Do not re-create files that need no change and do not regenerate the template from scratch. Every local import must resolve and every link must point to a registered route.'
      : isModification
        ? 'Return only the targeted minimal patch or modified files. Do not regenerate unaffected code.'
        : 'Return a modular multi-file React application. Keep src/App.jsx small and limited to providers, routing, shared layout composition, and top-level state. Put major pages in src/pages/ and logically independent UI in src/components/.';

    const promptText = `
=== CURRENT USER REQUEST (TOP PRIORITY) ===
"${userPrompt}"
${commandDirective ? `\nCOMMAND DIRECTIVE:\n${commandDirective}\n` : ''}${templateBlock}
=== EXISTING PROJECT STATE & GENERATED CODE ===
${existingCode.summary}

ACTIVE REACT SOURCE CODE (src/App.jsx):
\`\`\`jsx
${existingCode.rootCode || '// Empty project'}
\`\`\`
${existingCode.componentCode ? `\nADDITIONAL EXISTING COMPONENTS:\n\`\`\`jsx\n${existingCode.componentCode}\n\`\`\`` : ''}

=== RECENT GENERATION HISTORY & LINEAGE ===
${generationHistoryText}
${olderSummaryBlock}
=== DESIGN SYSTEM TOKENS ===
- Mood/Theme: ${designTokens.mood || 'Clean Neutral'}
- Primary Color: ${designTokens.primary || '#18181B'}
- Secondary Color: ${designTokens.secondary || '#71717A'}
- Background: ${designTokens.bg || '#F8F9FA'}
- Card Background: ${designTokens.cardBg || '#FFFFFF'}
- Text Color: ${designTokens.text || '#111827'}
- Border Radius: ${designTokens.radius || '14px'}
- Font Family: ${designTokens.font || 'Inter, sans-serif'}

=== INSTRUCTIONS FOR OUTPUT ===
Apply the requested changes to the ACTIVE SOURCE CODE.
Preserve existing state, structure, layout, styles, and components that are not affected by this instruction.
${outputInstruction}
The generated app will be built with its real package.json, then tested in Chromium on desktop and mobile.
Use bundled/local assets and system fonts; no CDN script imports or remote font links. External APIs require explicit local mocks or integration configuration and cannot be claimed verified otherwise.
Use real working event handlers and preserve existing installed dependencies, configuration and design tokens.
`;

    const systemPrompt = this.buildSystemPrompt({ isModification }) + (templateBlock
      ? '\n\nTEMPLATE MODE: the project starts from an approved template whose files, design tokens and component structure are given in the request. Follow the template\'s design system, keep its shared components and locked files intact, and make targeted changes. The template block overrides any generic layout preference above, except for explicit user design requests.'
      : '');

    const messages = [
      { role: 'system', content: systemPrompt },
      ...recentTurns,
      { role: 'user', content: promptText }
    ];

    return {
      systemPrompt,
      promptText,
      messages,
      isModification,
      templateApplied: Boolean(templateBlock),
      parentGenerationId: conversation?.activeGenerationId || null
    };
  }

  /**
   * Generates a concise human-readable summary of what changed
   */
  extractChangeSummary(userPrompt = '', previousCode = '', newCode = '') {
    const p = userPrompt.trim();
    if (!previousCode) return `Initial creation: ${p.slice(0, 45)}`;

    if (/header|navbar|nav/i.test(p)) return `Updated header & navigation based on: "${p.slice(0, 35)}"`;
    if (/sidebar|drawer|aside/i.test(p)) return `Modified sidebar layout based on: "${p.slice(0, 35)}"`;
    if (/color|theme|dark|light|blue|red|green|purple/i.test(p)) return `Updated styling & color scheme: "${p.slice(0, 35)}"`;
    if (/button|cta|action/i.test(p)) return `Adjusted action buttons & triggers: "${p.slice(0, 35)}"`;
    if (/table|grid|card|list/i.test(p)) return `Refined data display components: "${p.slice(0, 35)}"`;
    if (/modal|dialog|popup/i.test(p)) return `Added/modified interactive modal: "${p.slice(0, 35)}"`;
    if (/chart|graph|analytic|stat/i.test(p)) return `Added/updated analytics visualization: "${p.slice(0, 35)}"`;

    return `Modified application: ${p.slice(0, 50)}`;
  }
}

module.exports = new ContextBuilder();
