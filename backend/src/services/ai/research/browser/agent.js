/**
 * The research agent loop: the model (through OpenRouter tool calling) drives the browser tools until it decides the research is
 * sufficient or a budget ends it. There is no fixed browsing sequence: what to search, which result to open, which link to follow,
 * which image to inspect and when to stop are all the model's decisions. The loop only enforces limits.
 */
const MAX_CALLS_PER_TURN = 4;
const KEEP_FULL_RESULTS = 6;

function systemPrompt({ analysis, limits }) {
  return `You are a careful web researcher with a real Chromium browser. Your job: research an organisation, business, institution or topic so that an accurate, specific website can be written from REAL information. You do this the way a diligent person would: search, read the results, open the most authoritative sites, follow their menus into the pages that matter, read them, and note down what you learn.

RULES
- Everything on the website must come from pages you actually read. Never rely on memory for facts, names, numbers, dates or addresses.
- Prefer, in this order: the organisation's own official website, government and regulator sites, accreditation bodies, academic or institutional sites, then reputable news and reference sites. Social media, stock-photo sites and directory/aggregator sites are weak or unusable sources.
- PLAN, THEN ITERATE. First work out from the request and from what the subject is: what must be known to write about it accurately and completely (the topics in the analysis below are a first plan: add to it, drop what does not apply). Research in rounds: after every few pages compare what is recorded with that plan, name the gaps, and search or follow links for exactly those gaps. Use different, specific queries each time, chosen from what you have learned (names, terms and places you found), not generic ones. Stop when the planned topics are covered with sources, when further searching stops producing new information, or when the budget is nearly used. Do not follow a fixed script and do not repeat searches.
- Explore many pages of the official site (menus, "about", departments, programmes, facilities, leadership, news), not only the homepage: a thorough job reads at least 8-12 pages and records dozens of facts when the site has them. open_page shows only a preview; use extract_content to read a page's text and tables in full before recording facts from it. Use get_internal_links with a filter to find the right pages, and follow pagination when a list continues.
- After reading each useful page, record EVERY important fact on it with save_finding (a good page yields several): one self-contained claim, the page it came from (it must be a page you opened) and an exact quote from that page. Do not record anything you did not read.
- Research in BREADTH and DEPTH, as a thorough analyst would, never from one page: every kind of material THIS subject has, from its own official sources first, then follow their links into the pages that matter and on to the original documents, reports, publications or announcements they cite. CHECK the claims the subject makes about itself (figures, recognitions, rankings, prices, dates) against INDEPENDENT sources that are appropriate for this kind of subject (registries, regulators, indexes, review or standards bodies, credible news and press releases, whatever applies) and record what they state with their own page as the source. If two sources disagree, record both with their pages and dates.
- Record structured facts: whenever a fact is about a distinct thing (a person, a product, a figure, a place, an event, a case, a document - whatever kinds of things THIS subject has) give entity_type (a label you choose), fields (the attributes the page states) and relations to other things in save_finding. Let new kinds of things emerge: do not force a fact into a kind that does not fit. A figure keeps its unit, who counted it, and the date it is valid for. A name is never recorded as a figure. Never record a statement you cannot quote.
- Never write a fact, a date or a name that is not on the page you quote. If a topic has nothing on the web, list it in finish_research "missing"; do not fill it.
- Find real images that the content of the website will need: what this subject really looks like and does (its premises, its products, its work, its people where they are named on their own profile page, its events), judged from what you found and from the analysis.  Look at the images of the official pages first (discover_images with source_page_url), then image search. inspect_image every image you may use, and select_image only those that really show what the caption says and that came from a trustworthy source. Never choose stock photographs or unrelated pictures; it is better to select fewer images than to pass off an unrelated picture as the organisation's.
- Take a screenshot of the official homepage (capture_screenshot) so the website design can reflect the organisation's identity.
- If a site blocks you, shows a CAPTCHA, or robots.txt forbids a page, accept it and look elsewhere. Never try to get around it.
- If the information cannot be found, say so in finish_research (missing). Never invent it.
- Stop when the important sections are covered with sources, when further searching stops producing new information, or when your budget is nearly used. Then call finish_research.

BUDGET: at most ${limits.maxIterations} turns, ${limits.maxPages} pages, ${limits.maxSearches} web searches, ${limits.maxImageSearches} image searches, ${limits.maxImageInspections} image inspections, ${limits.maxSelectedImages} selected images. You may call up to ${MAX_CALLS_PER_TURN} tools per turn.

${analysis.focus === 'images' ? '\nTHIS RUN IS ONLY FOR PICTURES: the organisation is already known. Find additional real photographs of it (official pages first, then image search), inspect_image every candidate and select_image the ones that really show what their caption says. Do not spend turns on facts. Pictures that were already reviewed are listed as known and are refused again.\n' : ''}
WHAT THE REQUEST ASKS FOR (already analysed): ${JSON.stringify(analysis)}`;
}

function compact(messages) {
  const tools = messages.map((message, index) => ({ message, index })).filter((item) => item.message.role === 'tool');
  for (const { message } of tools.slice(0, Math.max(0, tools.length - KEEP_FULL_RESULTS))) {
    if (!message.__compacted && message.content.length > 500) {
      message.content = `${message.content.slice(0, 380)} ...[older result shortened; what mattered should already be in save_finding]`;
      message.__compacted = true;
    }
  }
}

const clip = (value, max) => (value.length > max ? `${value.slice(0, max)}...[truncated; use extract_content with an offset or focus for more]` : value);
const summarize = (name, result) => {
  if (name === 'open_page' || name === 'navigate_to_page') return `${result.title ? `"${String(result.title).slice(0, 50)}" ` : ''}${result.text_total_chars ?? 0} chars of text, ${result.headings?.length || 0} headings, ${result.link_counts?.same_site ?? 0} same-site links, ${result.tables || 0} tables`;
  if (name === 'extract_content') return `${String(result.text || '').length} chars returned${result.next_offset ? ' (more available)' : ''}`;
  if (name === 'save_finding') return result.recorded ? `${result.status}${result.note ? ` (${result.note})` : ''}` : `refused: ${result.error}`;
  if (name === 'search_web') return `${result.results?.length ?? 0} results from ${result.engine}`;
  if (name === 'discover_images') return `${result.candidates?.length ?? result.images?.length ?? 0} candidates`;
  if (name === 'inspect_image') return result.valid ? `valid ${result.width}x${result.height}, relevance ${result.relevance}` : `rejected: ${(result.reasons || [])[0] || 'unknown'}`;
  return JSON.stringify(result).slice(0, 100);
};
const brief = (args) => { const value = args?.query || args?.url || args?.source_page_url || ''; return String(value).slice(0, 120); };

/**
 * @param input { prompt, analysis, toolbox, ctx, service, model, signal, limits, log, onTurn }
 * @returns {{ stopReason, iterations, toolCalls, trace }}
 */
async function runResearchAgent({ prompt, analysis, toolbox, ctx, service, model, signal, limits, log, onTurn = () => {} }) {
  const messages = [
    { role: 'system', content: systemPrompt({ analysis, limits }) },
    { role: 'user', content: `Research this request thoroughly and then call finish_research:\n\n${prompt}` }
  ];
  const trace = [];
  const done = new Set();
  let toolCalls = 0;
  let idleTurns = 0;
  let stopReason = 'iteration_limit';
  let iterations = 0;
  const { session, state } = ctx;

  for (; iterations < limits.maxIterations; iterations += 1) {
    signal?.throwIfAborted();
    if (session.timeLeftMs <= 0) { stopReason = 'time_limit'; break; }
    const turnsLeft = limits.maxIterations - iterations;
    const last = turnsLeft <= 1;
    if (turnsLeft === 3 || session.timeLeftMs < 45000) messages.push({ role: 'user', content: `Budget notice: ${turnsLeft} turn(s) or little time left. Record any remaining findings and then call finish_research.` });
    compact(messages);
    let completion;
    try {
      completion = await service.generateCompletion(messages.map(({ __compacted, ...rest }) => rest), {
        model, tools: toolbox.definitions, tool_choice: last ? { type: 'function', function: { name: 'finish_research' } } : 'auto',
        temperature: 0.2, max_tokens: 2500, timeout: 90000, signal, reasoning: { effort: 'low', exclude: true }
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      // The first call failing means the model cannot drive tools at all; later failures end the research with what exists.
      if (iterations === 0) throw error;
      log?.warn(`research model call failed (${error.message}); ending the research with what was found.`);
      stopReason = 'model_error';
      break;
    }
    const calls = (completion.tool_calls || []).slice(0, MAX_CALLS_PER_TURN);
    onTurn({ iteration: iterations + 1 });
    if (!calls.length) {
      idleTurns += 1;
      if (idleTurns >= 2) { stopReason = 'model_stopped'; break; }
      messages.push({ role: 'assistant', content: completion.content || '' }, { role: 'user', content: 'Continue the research by calling a tool, or call finish_research if it is sufficient.' });
      continue;
    }
    idleTurns = 0;
    messages.push({ role: 'assistant', content: null, tool_calls: calls });
    for (const call of calls) {
      const name = call.function?.name;
      let args = {};
      let result;
      try { args = call.function?.arguments ? JSON.parse(call.function.arguments) : {}; } catch { result = { error: 'The arguments were not valid JSON.' }; }
      const handler = toolbox.handlers[name];
      const signature = `${name}:${JSON.stringify(args)}`;
      if (!result) {
        if (!handler) result = { error: `Unknown tool "${name}".` };
        else if (done.has(signature) && !['save_finding', 'finish_research'].includes(name)) result = { error: 'You already made exactly this call. Use its earlier result or try something different.' };
        else {
          done.add(signature);
          try { result = await handler(args); } catch (error) {
            if (signal?.aborted) throw error;
            result = { error: `The tool failed: ${String(error.message).split('\n')[0].slice(0, 200)}` };
          }
        }
      }
      toolCalls += 1;
      trace.push({ tool: name, target: brief(args), ok: !result?.error });
      // One line per tool call with what it really returned (a page's text length, a finding's verdict, an error): zero findings is explained by these.
      log?.info(`[RESEARCH_TOOL] ${name} ${brief(args)} -> ${result?.error ? `ERROR ${String(result.error).slice(0, 120)}` : summarize(name, result)}`);
      messages.push({ role: 'tool', tool_call_id: call.id, content: clip(JSON.stringify(result), limits.toolResultChars) });
      if (state.finished) break;
    }
    if (state.finished) { stopReason = 'finished'; iterations += 1; break; }
  }
  return { stopReason, iterations, toolCalls, trace: trace.slice(0, 200) };
}

module.exports = { runResearchAgent, systemPrompt };
