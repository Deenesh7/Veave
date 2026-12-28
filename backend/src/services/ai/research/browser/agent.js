/**
 * The research agent loop: the model (through OpenRouter tool calling) drives the browser tools until it decides the research is
 * sufficient or a budget ends it. There is no fixed browsing sequence: what to search, which result to open, which link to follow,
 * which image to inspect and when to stop are all the model's decisions. The loop only enforces limits.
 */
const MAX_CALLS_PER_TURN = 4;   // browsing calls (pages, searches, images) run per turn
const MAX_TOTAL_PER_TURN = 16;  // with bookkeeping calls (save_finding, select_image), which cost no browsing and are never dropped below this
const BOOKKEEPING = new Set(['save_finding', 'select_image', 'finish_research']);
const KEEP_FULL_RESULTS = 6;
// A read whose result was shortened may be made again: the page is served from the session's cache (no page budget is spent).
const REREADABLE = new Set(['open_page', 'navigate_to_page', 'extract_content', 'get_internal_links']);

function systemPrompt({ analysis, limits }) {
  return `You are a careful web researcher with a real Chromium browser. Your job: research an organisation, business, institution or topic so that an accurate, specific website can be written from REAL information. You do this the way a diligent person would: search, read the results, open the most authoritative sites, follow their menus into the pages that matter, read them, and note down what you learn.

RULES
- Everything on the website must come from pages you actually read. Never rely on memory for facts, names, numbers, dates or addresses.
- Prefer, in this order: the organisation's own official website, government and regulator sites, accreditation bodies, academic or institutional sites, then reputable news and reference sites. Social media, stock-photo sites and directory/aggregator sites are weak or unusable sources.
- PLAN, THEN ITERATE. First work out from the request and from what the subject is: what must be known to write about it accurately and completely (the research_plan or topics in the analysis below are a first plan: research every "required" category, then the optional ones; add what the subject turns out to have, drop what does not apply). Research in rounds: after every few pages compare what is recorded with that plan, name the gaps, and search or follow links for exactly those gaps. Use different, specific queries each time, chosen from what you have learned (names, terms and places you found), not generic ones. Stop when the planned topics are covered with sources, when further searching stops producing new information, or when the budget is nearly used. Do not follow a fixed script and do not repeat searches.
- Explore many pages of the official site (menus, "about", departments, programmes, facilities, leadership, news), not only the homepage: a thorough job reads at least 8-12 pages and records dozens of facts when the site has them. open_page shows only a preview; use extract_content to read a page's text and tables in full before recording facts from it. Use get_internal_links with a filter to find the right pages, and follow pagination when a list continues. Official PDF documents (prospectus, annual report, fee structure, brochure, accreditation letter) often hold the figures and lists a website needs: open them with open_page and quote them like any page.
- After reading each useful page, record EVERY important fact on it with save_finding (a good page yields several): one self-contained claim, the page it came from (it must be a page you opened) and an exact quote from that page. Do not record anything you did not read.
- ONE FACT PER save_finding. Never pack several facts into one claim ("it offers several programmes, has admissions routes and does research" is three findings: the programmes, the admission process, the research areas). An admissions page, for example, yields separate findings for the programmes open, the eligibility, the application process, the dates and the selection procedure, each with its own exact quote. Several save_finding calls in one turn are normal and cost no browsing.
- A page read may come with "answers_on_this_page": statements on that page that answer still-open subtopics. Check each against the page and save_finding the right ones (claim and evidence_quote as given, with the subtopic) in the same turn, before browsing on.
- SUBTOPICS: a required category of the plan lists its subtopics (e.g. eligibility, application procedure, dates, selection). Each needs its own verified fact of the right kind, saved with "subtopic": a date for a date, the person who holds a role NOW for a current-person subtopic (a founder, a former head or a name from an old page does not answer it). A general sentence that the category exists answers none of them. Look for each one (the official site's own pages and their sub-pages first), and name in finish_research "missing" the ones the official sources really do not publish.
- PEOPLE: say what the page says about tenure: "is the current Director", "was the first Director (1909)", "former Director". Never present a historical or former office holder as the current one.
- A LIST (programmes, departments, divisions, courses, facilities, awards, people) is one finding that names every item as the page does ("The programmes are: A, B, C and D"), quoting the list; each item the page shows becomes its own record. Do not shorten a list to "several programmes" or to its first item.
- USE EVERY TURN FULLY: a turn can hold up to ${MAX_CALLS_PER_TURN} browsing calls plus any number of save_finding calls. A good turn records every fact of the page(s) read in the last turn AND opens or reads the next 2-3 pages, all in the same turn. A turn with a single call wastes the budget.
- RECORD AS YOU READ: save the facts of a page in the turn right after reading it (together with your next browsing calls), not later; an older page result is shortened from the conversation. Do not open a new page while a page you read still has unrecorded facts for the plan.
- Research in BREADTH and DEPTH, as a thorough analyst would, never from one page: every kind of material THIS subject has, from its own official sources first, then follow their links into the pages that matter and on to the original documents, reports, publications or announcements they cite. CHECK the claims the subject makes about itself (figures, recognitions, rankings, prices, dates) against INDEPENDENT sources that are appropriate for this kind of subject (registries, regulators, indexes, review or standards bodies, credible news and press releases, whatever applies) and record what they state with their own page as the source. If two sources disagree, record both with their pages and dates.
- Record structured facts: whenever a fact is about a distinct thing (a person, a product, a figure, a place, an event, a case, a document - whatever kinds of things THIS subject has) give entity_type (a label you choose), fields (the attributes the page states) and relations to other things in save_finding. Let new kinds of things emerge: do not force a fact into a kind that does not fit. A figure keeps its unit, who counted it, and the date it is valid for. A name is never recorded as a figure. Never record a statement you cannot quote.
- ${require('../../../context/untrustedText').READER_RULE}
- Never write a fact, a date or a name that is not on the page you quote. If a topic has nothing on the web, list it in finish_research "missing"; do not fill it.
- Find real images that the content of the website will need: what this subject really looks like and does (its premises, its products, its work, its people where they are named on their own profile page, its events), judged from what you found and from the analysis.  Look at the images of the official pages first (discover_images with source_page_url), then image search. inspect_image every image you may use, and select_image only those that really show what the caption says and that came from a trustworthy source. Never choose stock photographs or unrelated pictures; it is better to select fewer images than to pass off an unrelated picture as the organisation's.
- Take a screenshot of the official homepage (capture_screenshot) so the website design can reflect the organisation's identity.
- If a site blocks you, shows a CAPTCHA, or robots.txt forbids a page, accept it and look elsewhere. Never try to get around it.
- If the information cannot be found, say so in finish_research (missing). Never invent it.
- Stop when the important sections are covered with sources, when further searching stops producing new information, or when your budget is nearly used. Then call finish_research.

BUDGET: at most ${limits.maxIterations} turns, ${limits.maxPages} pages, ${limits.maxSearches} web searches, ${limits.maxImageSearches} image searches, ${limits.maxImageInspections} image inspections, ${limits.maxSelectedImages} selected images. Each turn runs up to ${MAX_CALLS_PER_TURN} browsing calls (pages, links, searches, images); save_finding and select_image do not count towards that, so record every fact of a page in the same turn (up to ${MAX_TOTAL_PER_TURN} calls in all).

${analysis.focus === 'images' ? '\nTHIS RUN IS ONLY FOR PICTURES: the organisation is already known. Find additional real photographs of it (official pages first, then image search), inspect_image every candidate and select_image the ones that really show what their caption says. Do not spend turns on facts. Pictures that were already reviewed are listed as known and are refused again.\n' : ''}
WHAT THE REQUEST ASKS FOR (already analysed): ${JSON.stringify(analysis)}`;
}

function compact(messages) {
  const tools = messages.map((message, index) => ({ message, index })).filter((item) => item.message.role === 'tool');
  for (const { message } of tools.slice(0, Math.max(0, tools.length - KEEP_FULL_RESULTS))) {
    if (!message.__compacted && message.content.length > 500) {
      message.content = `${message.content.slice(0, 380)} ...[older result shortened; save_finding what mattered, or make the same call again to re-read it from the cache]`;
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
const brief = (args) => { const value = args?.query || args?.url || args?.source_url || args?.source_page_url || ''; return String(value).slice(0, 120); };

/**
 * @param input { prompt, analysis, toolbox, ctx, service, model, signal, limits, log, onTurn }
 * @returns {{ stopReason, iterations, toolCalls, trace }}
 */
/**
 * @param stall optional { turns, measure }: ends the run ('stalled') when `turns` turns in a row added nothing to measure() (the verified
 *   facts and pages read): a gap round that keeps searching or re-reading without recording anything stops instead of using all its turns.
 */
async function runResearchAgent({ prompt, analysis, toolbox, ctx, service, model, signal, limits, log, onTurn = () => {}, stall = null }) {
  const messages = [
    { role: 'system', content: systemPrompt({ analysis, limits }) },
    { role: 'user', content: `Research this request thoroughly and then call finish_research:\n\n${prompt}` }
  ];
  const trace = [];
  const done = new Map(); // call signature -> the tool message that answered it
  let toolCalls = 0;
  let idleTurns = 0;
  let stopReason = 'iteration_limit';
  let iterations = 0;
  let batchingNoted = false;
  const { session, state } = ctx;
  let lastMeasure = stall?.measure ? stall.measure() : 0;
  let flatTurns = 0;
  let stalled = false;

  for (; iterations < limits.maxIterations; iterations += 1) {
    signal?.throwIfAborted();
    if (session.timeLeftMs <= 0) { stopReason = 'time_limit'; break; }
    const turnsLeft = limits.maxIterations - iterations;
    const last = turnsLeft <= 1 || stalled;
    if (turnsLeft === 3 || session.timeLeftMs < 45000) messages.push({ role: 'user', content: `Budget notice: ${turnsLeft} turn(s) or little time left. Record any remaining findings and then call finish_research.` });
    compact(messages);
    let completion;
    try {
      completion = await service.generateCompletion(messages.map(({ __compacted, ...rest }) => rest), {
        task: 'research', model, tools: toolbox.definitions, tool_choice: last ? { type: 'function', function: { name: 'finish_research' } } : 'auto',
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
    // Every call the model made gets an answer: browsing calls beyond the per-turn limit are told to wait for the next turn instead of
    // vanishing (a turn of eight save_finding calls used to lose four facts without the model knowing).
    // All of them stay in the conversation and each is answered: one beyond MAX_TOTAL_PER_TURN is told it was not run (never silently dropped).
    const calls = completion.tool_calls || [];
    let browsing = 0;
    let finishedAt = -1;
    onTurn({ iteration: iterations + 1 });
    if (!calls.length) {
      idleTurns += 1;
      if (idleTurns >= 2) { stopReason = 'model_stopped'; break; }
      messages.push({ role: 'assistant', content: completion.content || '' }, { role: 'user', content: 'Continue the research by calling a tool, or call finish_research if it is sufficient.' });
      continue;
    }
    idleTurns = 0;
    messages.push({ role: 'assistant', content: null, tool_calls: calls });
    for (const [position, call] of calls.entries()) {
      const name = call.function?.name;
      let args = {};
      let result;
      try { args = call.function?.arguments ? JSON.parse(call.function.arguments) : {}; } catch { result = { error: 'The arguments were not valid JSON.' }; }
      const handler = toolbox.handlers[name];
      const signature = `${name}:${JSON.stringify(args)}`;
      if (!result && finishedAt >= 0) result = { error: 'Not run: the research was already finished in this turn.', code: 'FINISHED' };
      if (!result && position >= MAX_TOTAL_PER_TURN) result = { error: `Not run: at most ${MAX_TOTAL_PER_TURN} calls are run per turn. Make this call again in your next turn.`, code: 'TURN_LIMIT' };
      if (!result) {
        if (!handler) result = { error: `Unknown tool "${name}".` };
        else if (done.has(signature) && !['save_finding', 'finish_research'].includes(name) && !(REREADABLE.has(name) && done.get(signature)?.__compacted)) result = { error: 'You already made exactly this call. Use its earlier result or try something different.' };
        else if (!BOOKKEEPING.has(name) && browsing >= MAX_CALLS_PER_TURN) result = { error: `Not run: at most ${MAX_CALLS_PER_TURN} browsing calls are run per turn. Make this call again in your next turn.`, code: 'TURN_LIMIT' };
        else {
          if (!BOOKKEEPING.has(name)) browsing += 1;
          try { result = await handler(args); } catch (error) {
            if (signal?.aborted) throw error;
            result = { error: `The tool failed: ${String(error.message).split('\n')[0].slice(0, 200)}` };
          }
        }
      }
      toolCalls += 1;
      if (!BOOKKEEPING.has(name)) { try { require('../../../../utils/jobProfiler').noteResearch({ kind: 'tool', tool: name }); } catch { /* profiling is optional */ } }
      trace.push({ tool: name, target: brief(args), ok: !result?.error });
      // One line per tool call with what it really returned (a page's text length, a finding's verdict, an error): zero findings is explained by these.
      log?.info(`[RESEARCH_TOOL] ${name} ${brief(args)} -> ${result?.error ? `ERROR ${String(result.error).slice(0, 120)}` : summarize(name, result)}`);
      const answer = { role: 'tool', tool_call_id: call.id, content: clip(JSON.stringify(result), limits.toolResultChars) };
      messages.push(answer);
      if (!result?.error) done.set(signature, answer);
      if (state.finished && finishedAt < 0) finishedAt = position;
    }
    if (state.finished) { stopReason = stalled ? 'stalled' : 'finished'; iterations += 1; break; }
    // Pages read and not recorded from (relevant ones only, each named once) are pointed out before the next turn.
    // A model that makes one call per turn runs out of turns long before pages or time: it is told so, once.
    if (!batchingNoted && iterations + 1 >= 6 && toolCalls / (iterations + 1) < 1.6 && limits.maxIterations - iterations > 4) {
      batchingNoted = true;
      messages.push({ role: 'user', content: `Turn use: ${iterations + 1} of ${limits.maxIterations} turns are used with about ${(toolCalls / (iterations + 1)).toFixed(1)} call(s) per turn. Combine calls: in each turn, save_finding every fact of what you just read AND open or read the next 2-3 pages.` });
    }
    if (stall?.measure && stall.turns > 0) {
      const now = stall.measure();
      flatTurns = now > lastMeasure ? 0 : flatTurns + 1;
      lastMeasure = now;
      if (flatTurns >= stall.turns && !stalled) {
        // One last turn, which must be finish_research: what it could not find is named in "missing" (reported as unavailable, never filled).
        stalled = true;
        log?.info(`[RESEARCH_AGENT] wrapping up: ${flatTurns} turn(s) in a row recorded nothing new and read no new page`);
        messages.push({ role: 'user', content: `Nothing new was recorded and no new page was read in the last ${flatTurns} turns. Call finish_research now: name in "missing" each thing you looked for and the sources do not publish.` });
        continue;
      }
    }
    // The wrap-up turn ran and finish_research was not accepted: the round ends here all the same.
    if (stalled) { stopReason = 'stalled'; iterations += 1; break; }
    const reminder = toolbox.afterTurn?.();
    if (reminder) { messages.push({ role: 'user', content: reminder }); log?.info(`[RESEARCH_EXTRACTION] ${reminder.split('\n').filter((line) => line.startsWith('- ')).join(' ; ').slice(0, 400)}`); }
  }
  return { stopReason, iterations, toolCalls, trace: trace.slice(0, 200) };
}

module.exports = { runResearchAgent, systemPrompt };
