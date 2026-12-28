const Project = require('../../models/Project');
const Conversation = require('../../models/Conversation');
const ProjectVersion = require('../../models/ProjectVersion');
const AIUsage = require('../../models/AIUsage');
const openRouterService = require('../ai/openrouterService');
const sessionManager = require('../ai/sessionManager');
const { buildContext } = require('../ai/contextManager');
const { validateActions } = require('../ai/actionValidator');
const incrementalEditor = require('../ai/incrementalEditor');
const jobManager = require('../ai/jobManager');
const { researchForPrompt, planFor } = require('../ai/research/promptResearch');
const { scaffoldReactProject } = require('../project/reactScaffolder');
const fileManager = require('../project/fileManager');
const { AppError, NotFoundError, AIError } = require('../../utils/errors');
const logger = require('../../utils/logger');
const { hydrateFiles } = require('../storage/s3BlobStorage');
const projectAccess = require('../collaboration/projectAccess');
const finalValidationGate = require('../ai/finalValidationGate');

// The passed validation that covers a file list, carried on the list itself (not enumerable: it is never saved or sent).
const VALIDATED = Symbol('validated');
const attachValidated = (files, validated) => { Object.defineProperty(files, VALIDATED, { value: validated, enumerable: false, configurable: true }); return files; };

class AgentService {
  /** The instruction as the model sees it: when its result needs outside facts or photographs (decided from what it needs), the browser research is appended. */
  async _withResearch(userMessage, project, signal, onStatus) {
    const policy = await planFor({ prompt: userMessage, project, workflow: 'chat', signal });
    const found = await researchForPrompt({ prompt: userMessage, projectName: project?.name || '', signal, onStep: onStatus, policy });
    return found ? `${userMessage}\n\n${found.block}` : userMessage;
  }

  /** The project's lasting rules for this message: what the message does to them is read, and the rules that apply are returned. */
  async _memory({ userId, project, conversation, userMessage, selectedElement, signal }) {
    return require('../context/projectMemoryStage').open({ jobId: `chat_${Date.now().toString(36)}`, project, userId, conversation, prompt: userMessage, selectedElement, model: openRouterService.model, signal });
  }

  /** A message that only manages rules is answered without touching the project. */
  async _rulesOnly({ memory, conversation, project }) {
    const message = `${memory.note} The website was not changed.`.trim();
    conversation.messages.push({ role: 'assistant', content: message, meta: { rulesOnly: true } });
    await conversation.save();
    return { message, actions: [], files: project.files, rulesOnly: true };
  }

  /** The files the actions produced are judged against the lasting rules before they are kept (corrected, or refused). */
  async _keepRules({ memory, project, files, userMessage, signal }) {
    if (!memory.applicable.length) return files;
    const gate = await memory.gate({ before: project.files, after: files, request: userMessage, signal });
    if (gate.blocked) throw new AIError(gate.message);
    return gate.files;
  }

  /**
   * FINAL VALIDATION GATE. The lasting-rules correction runs after validation and may change files: the exact files to save must have
   * passed validation. `validated` is the result applyActions validated; unchanged files reuse it, changed ones are validated again (no
   * repairs) and a failure saves nothing. Returns the files to save, with the passed validation that covers them attached (_assertSaving).
   */
  async _finalFiles({ project, validated, files, signal }) {
    const finalGate = await finalValidationGate.ensureFinal({
      files, validated, label: `Agent edit of project ${project._id}`,
      revalidate: (candidate) => jobManager.validateCandidate(candidate, { signal, maxRepairs: 0, pageVerification: validated?.pageVerification || null })
    });
    if (finalGate.revalidated) project.validation = { ...(finalGate.report || {}), finalValidation: { revalidated: true, changedPaths: finalGate.changed.slice(0, 50) } };
    return attachValidated([...finalGate.files], finalGate.validated);
  }

  /** The last check before the project is saved: the files are exactly those a passed validation covered. */
  _assertSaving(files) {
    finalValidationGate.assertCommittable(files, files?.[VALIDATED] || null, 'Agent edit');
  }

  async _writeProject({ project, userId, files, label }) {
    const result = await require('../history/projectHistory').commitProjectChange({
      projectId: project._id, userId, kind: 'ai_edit', label: String(label || '').trim().slice(0, 200) || 'AI agent change', source: 'agent',
      baseRevision: project.revision || 0, files
    });
    project.files = files;
    if (result.project) project.revision = result.project.revision;
    return result;
  }

  async processMessage(userId, projectId, userMessage, imageBase64 = null, signal, selectedElement = null) {
    signal?.throwIfAborted();
    // Collaborators with edit rights can run the AI on a shared project; viewers and outsiders cannot.
    await projectAccess.requireProjectAccess(projectId, userId, 'editor', { needAi: true });
    const project = await Project.findById(projectId);
    if (!project) throw new NotFoundError('Project');
    project.files = await hydrateFiles(project.files);

    const conversation = await sessionManager.getOrCreateSession({
      projectId,
      userId,
      initialProject: project
    });

    conversation.messages.push({ role: 'user', content: userMessage });
    const memory = await this._memory({ userId, project, conversation, userMessage, selectedElement, signal });
    if (memory.onlyRules) return this._rulesOnly({ memory, conversation, project });

    const messages = buildContext(project, conversation, await this._withResearch(userMessage, project, signal), { selectedElement });
    if (memory.rules) messages.splice(1, 0, { role: 'system', content: memory.rules });
    
    const { content, usage, model: answeredBy } = await openRouterService.generateCompletion(messages, { task: 'edit_small' });
    
    const { parsed, actions } = this._parseResponse(content);
    
    const applied = await this.applyActions(project, actions, { signal, userMessage, selectedElement });
    const updatedFiles = await this._finalFiles({ project, validated: applied[VALIDATED], files: await this._keepRules({ memory, project, files: applied, userMessage, signal }), signal });
    this._assertSaving(updatedFiles);
    // The project is written first (one history transaction, only if nobody saved since it was read); the checkpoint and the
    // conversation are recorded only once that write succeeded, so a refused save leaves no phantom checkpoint.
    await this._writeProject({ project, userId, files: updatedFiles, label: userMessage });
    
    await sessionManager.recordCheckpoint(conversation, {
      prompt: userMessage,
      changeSummary: parsed.message || 'Agent modified project files',
      files: updatedFiles,
      activeCode: updatedFiles.find(f => f.path === 'src/App.jsx' || f.path === 'App.jsx')?.content,
      designTokens: project.settings?.theme || {},
      dependencies: project.dependencies,
      validation: project.validation
    });
    
    conversation.messages.push({
      role: 'assistant',
      content: parsed.message || 'Updated project.',
      actions
    });

    await conversation.save();
    
    if (usage && userId) {
      // The model that actually answered (the routed primary, or a fallback), as the router reports it.
      await this._trackUsage(userId, projectId, answeredBy, usage);
    }

    return { message: parsed.message, actions, files: updatedFiles };
  }

  async processStreamingMessage(userId, projectId, userMessage, imageBase64, onChunk, signal, selectedElement = null, onStatus = () => {}) {
    signal?.throwIfAborted();
    // Collaborators with edit rights can run the AI on a shared project; viewers and outsiders cannot.
    await projectAccess.requireProjectAccess(projectId, userId, 'editor', { needAi: true });
    const project = await Project.findById(projectId);
    if (!project) throw new NotFoundError('Project');
    project.files = await hydrateFiles(project.files);

    const conversation = await sessionManager.getOrCreateSession({
      projectId,
      userId,
      initialProject: project
    });

    conversation.messages.push({ role: 'user', content: userMessage });
    const memory = await this._memory({ userId, project, conversation, userMessage, selectedElement, signal });
    if (memory.onlyRules) { const done = await this._rulesOnly({ memory, conversation, project }); onChunk?.(done.message); return done; }

    const messages = buildContext(project, conversation, await this._withResearch(userMessage, project, signal, onStatus), { selectedElement });
    if (memory.rules) messages.splice(1, 0, { role: 'system', content: memory.rules });
    
    const fullContent = await openRouterService.streamCompletion(messages, { task: 'edit_small' }, onChunk);
    
    const { parsed, actions } = this._parseResponse(fullContent);
    const applied = await this.applyActions(project, actions, { signal, userMessage, selectedElement });
    const updatedFiles = await this._finalFiles({ project, validated: applied[VALIDATED], files: await this._keepRules({ memory, project, files: applied, userMessage, signal }), signal });
    this._assertSaving(updatedFiles);
    // The project is written first (one history transaction, only if nobody saved since it was read); the checkpoint and the
    // conversation are recorded only once that write succeeded, so a refused save leaves no phantom checkpoint.
    await this._writeProject({ project, userId, files: updatedFiles, label: userMessage });
    
    await sessionManager.recordCheckpoint(conversation, {
      prompt: userMessage,
      changeSummary: parsed.message || 'Agent modified project files',
      files: updatedFiles,
      activeCode: updatedFiles.find(f => f.path === 'src/App.jsx' || f.path === 'App.jsx')?.content,
      designTokens: project.settings?.theme || {},
      dependencies: project.dependencies,
      validation: project.validation
    });
    
    conversation.messages.push({
      role: 'assistant',
      content: parsed.message || 'Updated project.',
      actions
    });

    await conversation.save();

    return { message: parsed.message, actions, files: updatedFiles };
  }

  async applyActions(project, actions, { model = openRouterService.model, tokens, signal, onProgress, userMessage = '', selectedElement = null } = {}) {
    signal?.throwIfAborted();
    const validation = validateActions(actions);
    if (!validation.valid || !validation.actions.length) {
      throw new AIError(`AI returned no valid file actions${validation.errors?.length ? `: ${validation.errors.join(', ')}` : '.'}`);
    }
    // fileManager mutates file objects; keep candidate edits detached from the stored document.
    const originalFiles = (project.files || []).map(({ path, content, language, encoding }) => ({ path, content, language, encoding }));
    const scopeOperations = validation.actions.map((action) => ({
      path: action.path,
      operation: action.type,
      search: action.search,
      replace: action.replace,
      content: action.content,
      reason: action.reason
    }));
    if (selectedElement) {
      // Phase 3: the structured edit request of the selection (the agent has no model reading, so the word plan is the plan). A selection
      // that matches several places or no longer matches the project is refused before anything is written.
      const plan = incrementalEditor.classifyEditRequest(userMessage, selectedElement);
      const editRequest = require('../ai/editRequest').buildEditRequest({ projectId: project._id, prompt: userMessage, selectedElement, revision: selectedElement.revision, currentRevision: project.revision, files: originalFiles, plan });
      require('../ai/editRequest').assertTargetUsable(editRequest);
      incrementalEditor.validateStrictScopeOperations(userMessage, scopeOperations, originalFiles, selectedElement, { plan, editRequest });
    }
    let currentFiles = originalFiles.map(file => ({ ...file }));
    for (const action of validation.actions) {
      if (action.type === 'create_file') {
        currentFiles = fileManager.createFile(currentFiles, action.path, action.content);
      } else if (action.type === 'modify_file') {
        currentFiles = fileManager.modifyFile(currentFiles, action.path, action.content);
      } else if (action.type === 'patch_file') {
        const target = currentFiles.find((file) => file.path === action.path);
        if (!target) throw new AIError(`Patch target file not found: ${action.path}`);
        const occurrences = target.content.split(action.search).length - 1;
        if (occurrences !== 1) {
          throw new AIError(`Patch search must match exactly once in ${action.path}; matched ${occurrences} times.`);
        }
        target.content = target.content.replace(action.search, action.replace);
      } else if (action.type === 'delete_file') {
        currentFiles = fileManager.deleteFile(currentFiles, action.path);
      }
    }
    if (currentFiles.length === originalFiles.length && currentFiles.every(file =>
      originalFiles.some(original => original.path === file.path && original.content === file.content))) {
      throw new AIError('AI file actions made no changes. The existing project was not changed.');
    }
    const pageOperations = validation.actions.map((action) => ({
      path: action.path,
      operation: action.type === 'create_file' ? 'create' : action.type === 'delete_file' ? 'delete' : action.type === 'patch_file' ? 'patch' : 'modify',
      content: action.content,
      search: action.search,
      replace: action.replace
    }));
    const pageVerification = incrementalEditor.validatePageIsolationResult(userMessage, pageOperations, originalFiles, currentFiles);

    // Do not turn an imported framework into a different app by adding a React skeleton.
    for (const files of [originalFiles, currentFiles]) {
      const manifest = files.find(file => file.path === 'package.json');
      let pkg;
      try { pkg = manifest ? JSON.parse(manifest.content) : null; } catch { /* Rejected below. */ }
      const dependencies = { ...pkg?.dependencies, ...pkg?.devDependencies };
      if ((project.settings?.framework && project.settings.framework !== 'react') ||
          ['next', 'nuxt', 'vue', 'svelte', '@angular/core', 'astro', 'react-native'].some(name => dependencies[name]) ||
          files.some(file => /\.(vue|svelte|astro)$|(?:^|\/)(next|nuxt|svelte|astro)\.config\./.test(file.path)) ||
          (manifest && (!pkg || ['build', 'preview'].some(script => typeof pkg.scripts?.[script] !== 'string' || !pkg.scripts[script].trim()))) ||
          (!manifest && files.length && !files.some(file => file.path === 'src/App.jsx' || file.path === 'App.jsx' || file.path === 'src/App.js'))) {
        const error = new AppError('Unsupported project for agent validation: requires React sources or an existing React project with build and preview scripts. The project was not changed or verified.', 422);
        error.report = { status: 'blocked', stage: 'framework', reason: error.message, history: [], checks: [] };
        throw error;
      }
    }
    if (!currentFiles.some(file => file.path === 'package.json')) {
      if (!currentFiles.length || originalFiles.some(file => file.path === 'package.json')) {
        throw new AIError('AI actions removed the runnable project. The existing project was not changed.');
      }
      currentFiles = scaffoldReactProject(currentFiles.map(file => file.path === 'App.jsx' ? { ...file, path: 'src/App.jsx' } : file), {
        projectName: project.name, tokens
      });
    }
    const validated = await jobManager.validateCandidate(currentFiles, { model, tokens, signal, onProgress, pageVerification });
    signal?.throwIfAborted();
    project.validation = validated.report;
    validated.pageVerification = pageVerification;
    return attachValidated(validated.files, validated);
  }

  async handleErrorRecovery(userId, projectId, error, retryCount = 0, signal) {
    if (retryCount >= 3) throw new AIError('Max retries reached for error recovery');
    await projectAccess.requireProjectAccess(projectId, userId, 'editor', { needAi: true });
    const project = await Project.findById(projectId);
    if (!project) throw new NotFoundError('Project');
    
    const prompt = `The application crashed with the following error: ${error.message}. Please fix it.`;
    return this.processMessage(userId, projectId, prompt, null, signal);
  }

  _parseResponse(content) {
    let rawJson = content;
    
    // Strip markdown code fences if present
    const match = content.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    if (match) {
      rawJson = match[1];
    }

    try {
      const parsed = JSON.parse(rawJson);
      const validation = validateActions(parsed.actions || []);
      if (!validation.valid || !validation.actions.length) {
        throw new AIError(`AI Actions Validation Failed: ${validation.errors?.join(', ') || 'No file actions returned'}`);
      }
      return { parsed, actions: validation.actions };
    } catch (e) {
      logger.error(`Failed to parse AI response: ${e.message}`);
      if (e instanceof AIError) throw e;
      throw new AIError('Invalid response format from AI');
    }
  }

  async _createVersion(project, userId) {
    const versionCount = await ProjectVersion.countDocuments({ projectId: project._id });
    const newVersion = new ProjectVersion({
      projectId: project._id,
      userId: userId || null,
      version: versionCount + 1,
      label: `Auto-save v${versionCount + 1}`,
      files: project.files,
      dependencies: project.dependencies
    });
    await newVersion.save();
  }

  async _trackUsage(userId, projectId, model, usage) {
    const aiUsage = new AIUsage({
      userId,
      projectId,
      model,
      inputTokens: usage.prompt_tokens,
      outputTokens: usage.completion_tokens,
      totalTokens: usage.total_tokens
    });
    await aiUsage.save();
  }
}

module.exports = new AgentService();
