/**
 * The prompt for regenerating ONE page of a template site. It shows the model the page's current code in full, the few shared
 * pieces it needs to know (tokens, shared component sources), the other pages by name only (so it does not repeat them), and the
 * exact rules for what it may change. Nothing about the rest of the website is sent, which keeps the request small and the change local.
 */
const templateService = require('../templates/templateService');

const SHARED_SOURCE_LIMIT = 3500;
// A file the model may change is shown in full (a shortened file returned whole would lose its end); only a very large one is cut,
// and then it may only be changed with patches (see applyAnswer).
const OWNED_FILE_LIMIT = Number.parseInt(process.env.TEMPLATE_OWNED_FILE_LIMIT, 10) || 120000;
const FILE_LIMIT = OWNED_FILE_LIMIT;

const fence = (path, content, limit = FILE_LIMIT) => `// File: ${path}\n${String(content).length > limit ? `${String(content).slice(0, limit)}\n// ... (shortened)` : content}`;

function tokenSummary(template) {
  const tokens = templateService.tokensFromTemplate(template);
  return [
    `Mood: ${tokens.mood || template.designTokens?.mood || ''}`,
    'Use the semantic Tailwind colours only (bg-bg, bg-surface, bg-surface-2, border-line, text-fg, text-muted, bg-brand, text-on-brand); do not hard-code colours.',
    `Headings: ${template.typography?.headingFont || 'the template heading font'}; body: ${template.typography?.bodyFont || 'the template body font'}. ${template.typography?.scale || ''}`.trim(),
    `Layout: ${template.layout?.summary || ''}. Container: ${template.layout?.container || ''}. Section spacing: ${template.spacing?.section || ''}.`,
    `Responsive: ${template.responsive?.summary || ''}`
  ].filter(Boolean).join('\n');
}

const PLACEMENT_LABEL = { hero: 'the hero / main banner image', about: 'the About / introduction section', gallery: 'a gallery', project: 'a project or portfolio card (its cover image)', background: 'a section background image', 'page-background': 'the background of the WHOLE page (behind every section of this page)', section: 'the section named in the note' };

/** One line per uploaded picture: its path, size, what it shows and where the owner wants it. */
/**
 * A video the owner uploaded plays BEHIND a section (or the page). The element and its attributes are given exactly: a browser only
 * autoplays a video that is muted and inline, and a video put in an <img> or as a CSS background does not play at all.
 */
const VIDEO_RULES = (videos) => `USER VIDEOS (the owner uploaded ${videos.length === 1 ? 'this video' : 'these videos'}; ${videos.length === 1 ? 'it is' : 'they are'} already in the site): ${videos.map((video) => `"${video.path}"`).join(', ')}.
A video is used as a BACKGROUND (that is what the owner wants unless the instruction names another use). Never put a video in an <img>, never use it as a CSS background-image, never change its path. The section that gets it becomes <section> or the Section wrapper with className "relative isolate overflow-hidden" and a min height that suits its content (for example min-h-[70vh] for a hero). Its FIRST child is exactly (the element of the video that section gets):
${videos.map((video) => `<video src="${video.path}" autoPlay muted loop playsInline preload="auto" disablePictureInPicture aria-hidden="true" tabIndex={-1} className="absolute inset-0 -z-10 h-full w-full object-cover motion-reduce:hidden" />`).join('\n')}
followed by a readability overlay <div className="absolute inset-0 -z-10 bg-black/45" aria-hidden="true" /> (or a gradient), and the section's existing text and buttons stay in a normal Container above it with light text colours that stay readable. muted, playsInline and autoPlay are required (without them browsers refuse to start it), loop keeps it running, motion-reduce:hidden leaves visitors who ask for less motion with the overlay and the section's background colour. For a whole-page video background use the same element with "fixed" instead of "absolute" and wrap the page content in a root <div className="relative isolate min-h-screen">. Use each video once, in the section the OWNER WANTS IT AS / the instruction names; if none is named, the first (hero) section. THE WHOLE SECTION GETS IT: a section is every element the instruction lists for it (a picture, paragraphs, a heading, a list, figures). When those elements are not already one <section> in the code (they are loose elements inside a container), put ONE new wrapper (<section> or <div> with "relative isolate overflow-hidden") around ALL of them, starting at the first element listed and ending at the last, and put the video in that wrapper. Never wrap only the heading or only the list, and never put the video in a different part of the page than the one the instruction names or the picture it points to. Do not add controls, a sound or a play button.`;

const AUTO_PLACE_RULES = `AUTO-PLACED PHOTO (the owner added the photo(s) above from the web and left EVERYTHING to you: where it goes, how big it is, and the words that go with it):
1. LOOK at the photo (its description, subjects, size and shape above) and decide which existing section of THIS page it suits best. If no section suits it, add ONE new section for it in the right place in the page order (never at the very top above the hero unless it is a hero picture, never between a heading and its own content).
2. SIZE IT FOR ITS SHAPE. A portrait photo (taller than wide) is a framed portrait of moderate size (for example aspect-[3/4], max-w-xs or max-w-sm, rounded, beside its text in a two-column layout), NEVER a full-width banner. A landscape photo may be wide (aspect-video or aspect-[4/3]) inside the section's container. A square photo is a card (aspect-square). A very large source is always shown in a frame with w-full h-full object-cover (or object-top for a portrait of a person), never at its natural pixel size.
3. WRITE THE CONTENT THAT GOES WITH IT: a clear heading and 1 to 3 short paragraphs (and a caption, name or role line when the photo shows a person) in the website's own voice, in the same section as the photo. Use only what the page, the photo description and the owner note say; never invent a name, title, number, date or achievement. When the photo shows a person whose name is not known, write a neutral caption and ask nothing; do not make up a name.
3b. A LOGO, emblem, badge, seal or other graphic (not a photograph) is never cropped and never large: show it whole with object-contain, with a limit such as h-24, h-32 or max-w-[240px] (it may sit beside the heading or in the section about the organisation), and write a short line about it. Its text must stay readable and upright.
4. Use the photo EXACTLY as attached (exact path). Do not generate, redraw, replace, enhance or add any other picture. Keep every other section as it is.`;

function photoBlock(attachments) {
  const lines = attachments.map((photo) => {
    const details = [
      photo.width && photo.height ? `${photo.width}x${photo.height}px, ${photo.width >= photo.height ? 'landscape' : 'portrait'}` : '',
      photo.caption ? `shows: ${photo.caption}` : '',
      photo.tags?.length ? `subjects: ${photo.tags.join(', ')}` : '',
      photo.placement ? `OWNER WANTS IT AS: ${String(photo.placement).startsWith('section-background:') ? `the BACKGROUND of the "${String(photo.placement).slice(19)}" section of this page only: one full-bleed layer behind that section's content (object-cover is right for a background), with a dark or light overlay so the text stays readable; every other section stays as it is` : String(photo.placement).startsWith('section:') ? `placed in the "${String(photo.placement).slice(8)}" section of this page (only in that section; if the owner note says "background", use it as that section's background)` : (PLACEMENT_LABEL[photo.placement] || photo.placement)}` : '',
      photo.note ? `owner note: "${photo.note}"` : '',
      photo.plannedFor ? `PLANNED FOR the "${photo.plannedFor}" section of the PAGE PLAN: it is that section's picture` : ''
    ].filter(Boolean).join('; ');
    if (photo.kind === 'video') return `- <video src="${photo.path}" ...>  (VIDEO file "${photo.name}"${photo.durationSeconds ? `, ${photo.durationSeconds}s` : ''}${details ? `; ${details}` : ''})`;
    return `- <img src="${photo.path}" ...>  (file "${photo.name}"${details ? `; ${details}` : ''})`;
  }).join('\n');
  const videos = attachments.filter((photo) => photo.kind === 'video');
  // A photo the page plan already placed: it is shown in that section, with nothing written for it (the plan's records are the content).
  const planned = attachments.some((photo) => photo.plannedFor)
    ? '\nA photo PLANNED FOR a section of the PAGE PLAN goes inside that section as its picture (in the place its layout gives a picture). Do NOT add a section, heading, paragraph or caption for it, and never write its description ("shows: ...") as visible text anywhere on the page: the description is only its alt text. The rules below apply only to the photos without a planned section.'
    : '';
  return `${videos.length ? `${VIDEO_RULES(videos)}\n\n` : ''}USER PHOTOS (the user uploaded these pictures for this change; they are already in the site):\n${lines}${planned}\nPlace every photo where its OWNER WANTS IT AS / owner note / the instruction says. If none says, put each photo in the section whose subject matches what it shows. Use each photo exactly once with its exact path and a meaningful alt text (use the description above). An ordinary photo goes in a fixed-aspect frame (aspect-[4/3], aspect-square or aspect-video) with w-full h-full object-cover, and loading="lazy" below the fold.
WHOLE-PAGE BACKGROUND: when a photo is wanted as the background of the whole page (OWNER WANTS IT AS the background of the WHOLE page, or the instruction says so), wrap the page's content in a root <div className="relative isolate min-h-screen"> whose first child is <img src="EXACT_PATH" alt="" aria-hidden="true" className="fixed inset-0 -z-10 h-full w-full object-cover" /> followed by a readability overlay <div className="fixed inset-0 -z-10 bg-black/40" aria-hidden="true" />. Then make this page's own sections see-through so the picture shows: remove their solid background colours or use a translucent one (for example bg-bg/70 with backdrop-blur-sm on cards and panels) and switch their text to colours that stay readable on the photo. This background belongs to THIS page only: put it only in this page's own file, never in a shared component, the layout, the navigation, the footer, src/index.css, the body/html element or any other page, so every other page of the website keeps its own look. The picture must cover the page at every screen width, never repeat and never stretch.
BACKGROUND PHOTOS: when a photo is wanted as a background (OWNER WANTS IT AS a section background image, or the owner note or the instruction says "background"), do NOT put it in a framed card. Make that section's wrapper "relative isolate overflow-hidden" with a min height that suits its content (for example min-h-[60vh] for a hero), put the photo as the first child <img src="EXACT_PATH" alt="" aria-hidden="true" className="absolute inset-0 -z-10 h-full w-full object-cover" />, add a dark/brand overlay sibling <div className="absolute inset-0 -z-10 bg-black/45" aria-hidden="true" /> (or a gradient) so the text stays readable, and keep the section's content in a normal Container above it with light text colours that stay readable on the photo. The picture must fill the whole section on every screen width, never repeat, never stretch, and the section's existing text and buttons must remain. Never change a path, never swap a photo for another picture, and never leave out a photo that is listed here. A video listed under USER VIDEOS is never placed with <img>.`;
}

/**
 * Website-level context, the same for every page of one website: what the website is for, and what the other pages and the pages
 * already written in this run say, so each page keeps the same voice and does not repeat another page.
 */
function themeBlock(theme) {
  if (!theme) return '';
  const parts = [];
  const t = theme.typography;
  if (t) parts.push(`typography: headings ${t.headingFont || 'template font'} ${t.headingWeight}, body ${t.bodyFont || 'template font'} ${t.bodyWeight}, line height ${t.bodyLineHeight}`);
  if (theme.colors) parts.push(`colours: ${Object.entries(theme.colors).map(([key, value]) => `${key} ${value}`).join(', ')}`);
  if (theme.appearance) parts.push(`appearance: ${Object.entries(theme.appearance).map(([key, value]) => `${key} ${value}`).join(', ')}`);
  return `THEME CHOSEN BY THE OWNER (already applied to the whole website through its design tokens and CSS; it is final): ${parts.join('; ')}. Use only the semantic Tailwind colour classes and the font utilities (font-serif for headings, font-sans for body); never hard-code colours or font families, and never change the fonts or colours of this page.`;
}

function websiteBlock({ name = '', brief = '', theme = null, pages = [], written = [], plan = null, page = null, mode = 'edit' }) {
  const lines = [`WEBSITE${name ? ` "${name}"` : ''} (every page below belongs to this one website and must share its voice, vocabulary and visual language):`];
  if (brief) lines.push(`WEBSITE BRIEF from the owner (this is what the website is; it applies to every page, so do not ask for it again):\n${String(brief).trim().slice(0, 4000)}`);
  if (theme) lines.push(themeBlock(theme));
  if (plan) {
    const identity = plan.identity || {};
    lines.push([
      `WEBSITE PLAN (already decided for this website; follow it):`,
      `- Kind of website: ${identity.category}${identity.organizationType ? ` (${identity.organizationType})` : ''}. Name: ${identity.name}${identity.namePlaceholder ? ' (a generic name: the owner has not given one)' : ''}.`,
      identity.purpose ? `- Purpose: ${identity.purpose}` : '',
      identity.audience?.length ? `- Audience: ${identity.audience.join('; ')}` : '',
      identity.primaryActions?.length ? `- What visitors should be able to do: ${identity.primaryActions.join('; ')}` : '',
      identity.tone ? `- Tone: ${identity.tone}` : '',
      plan.theme ? `- Visual theme (already applied to the design tokens: use the semantic colour classes bg-bg, bg-surface, text-fg, text-muted, bg-brand, text-on-brand and never hard-code colours): ${plan.theme.mood || 'as described'}; brand ${plan.theme.colors.brand}, background ${plan.theme.colors.bg}, text ${plan.theme.colors.fg}.` : '',
      plan.requirements?.length ? `- Functional needs: ${plan.requirements.join('; ')}` : '',
      `- Menu: ${(plan.navigation || []).map((item) => `${item.label} (${item.route})`).join(', ')}. Main call to action: "${plan.cta?.label}" (${plan.cta?.route}).`
    ].filter(Boolean).join('\n'));
    if (plan.terminology?.length) lines.push(`Vocabulary of this website (the template's word -> use this): ${plan.terminology.map((item) => `${item.from} -> ${item.to}`).join('; ')}`);
    if (plan.avoidTerms?.length) lines.push(`These words, names and records belong to the template's ORIGINAL website and must NOT appear anywhere on this page: ${plan.avoidTerms.join(', ')}.`);
    const entry = page && (plan.pages || []).find((item) => item.route === page.route);
    if (entry) lines.push(`THIS PAGE IN THE PLAN: ${entry.name} (${entry.route}). Purpose: ${entry.purpose}\nSections it needs: ${(entry.sections || []).join('; ') || 'as fits its purpose'}${entry.contentNeeds ? `\nContent it needs: ${entry.contentNeeds}` : ''}${entry.imageNeeds ? `\nPictures it needs: ${entry.imageNeeds}` : ''}`);
    const pictures = mode === 'website' && page ? require('./templateSiteImages').picturesForPage(plan, page.route) : [];
    if (pictures.length) lines.push(`PICTURES MADE FOR THIS PAGE (real files already in the site; use each one once, in a fixed-aspect frame with w-full h-full object-cover and the alt text shown):\n${pictures.map((item) => `- <img src="${item.path}"> (${item.aspect}) alt="${item.alt}" — shows: ${item.subject}`).join('\n')}`);
    if (mode === 'website') lines.push('SECTION MAPPING: for every section of the current page, work out what it is FOR (for example: a gallery of past work, a statement of approach, a call to start a project, testimonials, a journal) and write the equivalent section for this kind of website (for programmes or services, why choose us, the main action of this website, testimonials from its own audience, news). Never swap single words: rewrite each section\'s heading, text, buttons and captions for its new purpose, and drop sections that have no equivalent.');
    if (mode === 'website') lines.push('TEMPLATE FOUNDATION: keep the template\'s layout components, section structure patterns, design tokens, responsive behaviour and routing. Replace everything that says what the website is about: headings, paragraphs, labels, captions, calls to action, sample records and pictures. Remove sections that do not fit this website and add the sections this page needs.');
  }
  if (pages.length) lines.push(`All pages of the website:\n${pages.map((item) => `- ${item.name} (${item.route})${item.description ? `: ${item.description}` : ''}`).join('\n')}`);
  if (written.length) lines.push(`Pages already written for this website (keep the same tone; do not repeat their headlines or copy):\n${written.map((item) => `- ${item.name}: ${item.headings.join(' / ')}`).join('\n')}`);
  lines.push('The USER INSTRUCTION below is about this page only. If it conflicts with the website brief, the instruction wins for this page.');
  return lines.join('\n');
}

// The system-level instruction for turning a template page into a page of another kind of website (website mode only).
const TRANSFORM_PREAMBLE = `You are transforming an existing website template into a website for the user's specified industry. Do not merely replace the website name or a few text strings. Understand the semantic purpose of every existing section and rewrite the content, headings, CTAs, navigation labels and visual assets to match the intended website category. Preserve useful layout and design characteristics, but never retain unrelated industry-specific content. The final page must genuinely represent the requested website.`;

const RULES = `You change ONE page of an existing React + Vite + Tailwind website. The website, its design system and its other pages already exist and must stay exactly as they are.

RULES:
1. Apply the user's instruction to this page only. Keep everything the instruction does not mention: the page's other sections, copy, structure and images stay as they are (except when the instruction also asks to replace or convert the existing content: then rule 13 decides).
2. You may change ONLY the files listed under "FILES YOU MAY CHANGE", and create NEW files under src/components/ or src/data/. Any other change is discarded.
3. Never touch src/App.jsx, src/data/site.js, package.json, the config files, the shared components, or another page. The route and the navigation already exist.
4. Keep the page's default export and its name. Keep every import valid: import only files that exist or that you create, and only packages already used in the project (react, react-router-dom, lucide-react and the others in the existing imports).
5. Keep the design system: the semantic colours and fonts of the template, the Section / SectionHeading / Container pattern, and a layout that works from 375px to 1440px wide. Do not add inline colours or fixed pixel widths for layout, EXCEPT when the owner names an exact colour, size or font ("make it black", "red button", "font size 24"): then use exactly what was named (for a colour a class such as bg-black or an arbitrary value such as bg-[#000000]) and never substitute the nearest design token or a similar colour. If the named value is not what you applied, the work is not done.
6. Images: use only the photos the user uploaded (listed under USER PHOTOS), the verified image URLs given below (if any), or images already on the page, in a fixed-aspect frame with object-cover, with meaningful alt text; never use the same picture in two places of the page: every spot gets its own (a photo the owner wants as a section BACKGROUND instead fills that whole section: absolute inset-0 object-cover behind a readability overlay, see BACKGROUND PHOTOS). Pictures already on the page whose path starts with /assets/images/uploaded- were uploaded by the owner: keep their path and place unless the instruction explicitly says to remove or move them. Never invent image links and never leave an empty image box or draw a placeholder: where there is no real photo for a spot, draw no image frame at all and use the image-free arrangement of that section (type-led, with a rule, a numeral or a tinted band from the design tokens). Do not use a /images/gen-*.jpg picture unless it is listed under PICTURES MADE FOR THIS PAGE, and never use one made for another page. Do not ask for or create new pictures: pictures are only made when the owner asks for them.
7. Prefer a small exact "patch" (a unique search block copied from the code shown) for small edits; return the complete new file with "modify" when the page is rewritten substantially.
8. If the instruction says what the page or website is FOR or ABOUT (for example "make this page for the school website" or "turn this into a hospital page"), it is a CONTENT REWRITE for that subject, not a small edit. It overrides the website brief and plan for this page. Replace the old subject everywhere on the page (headings, paragraphs, labels, button text, captions, alt texts and the way the sample records are described) with real content for the new subject, so no word of the old subject is left. Keep the layout, components, imports, routes, links and design tokens. When fewer true records exist than the template has sample records (cards, timeline entries, awards, statistics), show only the true ones and remove the surplus sample records: never fill them with invented or placeholder entries. A component or data file that OTHER pages also use is never changed: leave it exactly as it is, and for this page write the section as markup in the page, or in a NEW file under src/components/ or src/data/ (your own copy, with its own name), so every other page stays exactly as it is. Never invent facts (no statistics, fees, dates, names, rankings); where a fact is not known leave it out, or use general wording that claims nothing specific. Never write a placeholder, a stand-in entry or "details will be confirmed".
9. AI ANSWERS: when the owner asks for the website to answer visitors with AI (an assistant box, a popup that explains or generates content, "ask AI"), call window.VEAVE_AI.ask(question, { topic }). The helper already exists on every page; it returns a Promise of a plain-text answer written from this website's own content. Never call any other AI API, never put keys or URLs in the code, and never invent a server. Show the popup at once with a clear loading line, then the answer (render it as plain text); if the call fails or window.VEAVE_AI is missing, show a clear error line such as "The assistant could not answer right now. Please try again." with a retry; never replace the answer with a predefined text and never keep a list of canned answers. A popup is a real dialog: role="dialog", a close button, Escape closes it, and it never blocks the rest of the page.
10. FUNCTIONAL REQUIREMENT: build working behaviour, not a picture of it. Read the whole instruction first and list every feature, interaction and behaviour it asks for; each one must work. Buttons do their action, tabs switch real content, forms accept and process the input, search searches the real content, dropdowns change what is shown, popups open and close (Escape and a close button), navigation opens the right page or section. Never add a control that only looks functional. Do the thing at the moment the owner described: if they say a popup opens when a button is clicked, it opens on that click, not after another click. Never remove or replace an existing working integration (such as the website assistant) with fixed text unless the owner explicitly asks for fixed text. Never add unused arrays, variables, functions or response objects to look complete, never invent a success message, never simulate an API reply, and never mention window.VEAVE_AI unless the code really asks it the visitor's own question and shows the answer. Use the project's existing integration through its real interface. A control that is pressed with missing input must answer with visible feedback (a clear message), never silently return. Think through the journey: what the visitor sees on opening, on clicking each control, on typing, on submitting, and what happens when it fails, then implement the loading, success, empty and error states. Change only the files and components the request needs and keep existing routes, styling, state and features. Before you answer, check every requirement of the instruction against your code: the component exists, the handler is connected, it does the requested action, the interface shows the result. If something cannot be built because an integration or setting is missing, do not fake it: say so in the visible interface text only if the owner asked for it, and keep the rest working.
11. LINKS MUST KEEP WORKING: the menu, footer and other pages link to detail pages by a record's id or slug (for example /listings/mbbs, /neighbourhoods/lincoln-park). When you rewrite the records in a data file, KEEP the id / slug of every record that a link points to (change its content, not its id), or update every link you are allowed to change to an id / slug that exists. You cannot edit src/data/site.js, so never remove or rename a record whose id appears in it or in a route shown under "OTHER PAGES". A link to a record that no longer exists opens a "not found" page. Every link and button you write must lead to a route that exists or to a record that exists in the data.
12. NO DUPLICATE SECTIONS: each section appears once on the page. Never render the same section (same title) twice, and never keep an old section next to its replacement: replace it.
${'13. COMBINED REQUESTS (REPLACE + ADD): read what the owner wants done to the existing content before you write. "Add a section" only adds one and rule 1 applies. When the instruction ALSO says to replace, update or convert the existing content ("replace the existing website content with the real information of X", "make this about X", and add something as well), it is a transformation: rule 1 does not apply to the existing sections. Go through EVERY section of the page and decide: UPDATE it (same component and layout, new wording), REPLACE it (its content belongs to another subject, for example a personal biography, skills, a portfolio timeline or a "contact me" line, so write what the new subject needs in that place), REMOVE it (nothing fits and it would repeat another section) or KEEP it (it is already about the new subject). Then add the new section where the owner said. Never only append the new section and leave the old content below or above it. No heading, paragraph, button, label, alt text or sample record of the old subject may remain on the page. Keep the design: layout, components, theme, typography, spacing, responsive behaviour, imports, routes and links. Edit the existing sections instead of creating parallel ones. When the page content below the sections is shared with other pages, write your own copy as the page markup or in a NEW file, never change the shared file.'}
${'14. RESEARCHED ITEMS AS CARDS: when the instruction asks for researched items (publications, patents, projects, funding, facilities, scholars, collaborations, achievements ...) as cards, use ONLY the verified findings given under the research block. One card per individual item: a category label, a title, a short description, a statistic and a date only when the research gives them, the source name, and a link to the source page when there is one (an external link opens in a new tab with rel="noopener noreferrer"). An aggregate figure (a total count, a ranking) is a statistic on a card about that topic, never a card pretending to be one publication. Never invent an item, number, date or link to fill the grid; fewer true cards are correct. Use one existing card component and grid for all of them. NEVER put a link (<a>, Link, NavLink) inside another link: if the existing card component already renders the whole card as a link, do not add a second link inside it (show the source name as plain text, or give the card the source URL as its single link); if you add a source link inside a card, the card itself must not be a link. A nested link makes the browser test fail.'}
${'15. NO PLACEHOLDERS, EVER: never write a placeholder milestone, award, project, statistic, person, testimonial or description, "details will be confirmed", "coming soon", "to be announced", a bracketed [Add ...] text, lorem ipsum or an empty image frame. A section, card, timeline entry or list item exists only when real, researched information backs it. When there is little to show, show less: fewer entries, a shorter section, or no section.'}
${'16. DESIGN: build the page like a professionally designed institutional website. When a CONTENT ARCHITECTURE is given, follow it exactly: its sections, their order, their layouts (put data-layout on each section root) and their records; each kind of content has its own arrangement. Otherwise choose the arrangement from the content (a person: portrait or typographic profile; figures: a clean metrics band; dated milestones: a timeline; projects: project cards; facilities: image-led), vary it from section to section, separate sections clearly (background changes from the design tokens), keep spacing consistent, use large editorial type for headings and a readable measure for text, and never put every kind of content into the same card.'}`;

/**
 * @param {object} p
 * @param {object} p.template      the resolved template (design tokens, shared files)
 * @param {object} p.page          { name, route, description, componentPath }
 * @param {Array}  p.otherPages    [{ name, route, description }]
 * @param {string} p.instruction
 * @param {Array}  p.ownedFiles    [{ path, content }] files the model may change
 * @param {Array}  p.sharedFiles   [{ path, content }] read-only context
 * @param {string} p.entityBlock   verified named-entity images (optional)
 * @param {object} p.repair        { diagnostics: string[], candidate: [{path, content}] } when a previous attempt was rejected
 * @param {string} p.conversionBlock what converting the page to another kind of website means for it (templateContentAudit.conversionBlock)
 */
/**
 * The structured task the model works from, resolved before it is called (templateIntentResolver): what the request is, where it lives in
 * the code, what may change, what must survive and how the result is checked. Local requests get a short block (narrow context);
 * requests that reach shared parts also list the dependency results.
 */
function taskContextBlock(task, scope = null) {
  if (!task) return '';
  const element = task.target.element;
  const lines = [`TASK CONTEXT (resolved from your request and the code before editing; it decides what you may change):`];
  lines.push(`- Kind of change: ${task.level}${task.levels.length > 1 ? ` (also: ${task.levels.slice(1).join(', ')})` : ''}`);
  lines.push(`- What the owner wants: ${task.intention}`);
  if (task.outcome.changes.length) lines.push(`- Expected result: ${task.outcome.changes.join('; ')}`);
  lines.push(`- Target: ${task.target.files.length ? task.target.files.join(', ') : 'the page'}${task.target.component ? ` (component ${task.target.component})` : ''}${task.target.sections.length ? `; sections: ${task.target.sections.join(', ')}` : ''}`);
  if (element) {
    lines.push(`- Selected element: <${element.tag || 'element'}> at ${element.file}:${element.line}${element.text ? ` showing "${String(element.text).slice(0, 80)}"` : ''}${element.handlers.length ? `, handlers ${element.handlers.join(', ')}` : ''}${element.repeated ? `, repeated once per record by .map()${element.dataSource ? ` over ${element.dataSource.name}${element.dataSource.file ? ` (${element.dataSource.file})` : ''}` : ''}` : ''} (${element.status}; the selection is where to look, not a limit on what the request may reach)`);
    if (element.hierarchy.length) lines.push(`- Component hierarchy: ${element.hierarchy.join(' > ')}`);
  }
  if (task.target.element?.usedBy?.length > 1 || task.impact.pages.length > 1) lines.push(`- Reaches: ${task.impact.pages.join(', ')} (${task.impact.routes.join(', ')})`);
  const classes = scope?.classes;
  if (classes) {
    lines.push(`- Files you may change: ${scope.ownedList.join(', ')}`);
    if (classes.sharedTargeted.length) lines.push(`- Shared files you may change because the request targets them: ${classes.sharedTargeted.join(', ')}`);
    if (classes.unrelatedShared.length) lines.push(`- Shared files you must NOT change (read-only): ${classes.unrelatedShared.slice(0, 12).join(', ')}`);
  }
  if (task.preserve.length) lines.push(`- Preserve:\n${task.preserve.slice(0, 10).map((item) => `  * ${item}`).join('\n')}`);
  lines.push(`- Checked afterwards: ${task.validation.join(', ')}`);
  lines.push('Make the smallest change that fully does what was asked: edit the exact element or component; use "patch" edits, not a rewritten file, unless the file must change structurally. Keep every import and export valid.');
  return lines.join('\n');
}

function buildPageMessages({ template, page, otherPages = [], instruction, ownedFiles, sharedFiles = [], entityBlock = '', attachments = [], repair = null, siteContext = null, siteWide = false, intent = null, policy = null, researchBlock = '', sectionFiles = [], usageBlock = '', workList = [], conversionBlock = '', sourceMaterial = '', frameFiles = [], taskContext = '' }) {
  const mode = siteContext?.mode === 'website' && siteContext?.plan ? 'website' : 'edit';
  const system = `${mode === 'website' ? `${TRANSFORM_PREAMBLE}\n\n` : ''}${siteWide && mode !== 'website' ? SITE_WIDE_RULES : rulesFor(mode)}

DESIGN SYSTEM (${template.name}):
${tokenSummary(template)}`;
  const pictureOnly = require('./templateValidationService').isPictureOnlyEdit(instruction, attachments, policy);
  const limited = !siteWide && mode === 'edit' && !pictureOnly && !policy?.wholeFile && require('./templateValidationService').keepRatioFor({ instruction, attachments, policy });
  const aiAnswers = require('./templateValidationService').wantsAiAnswers(instruction, policy);
  // The owner picked a section and sees its texts in the browser. Say which of the files above really contain them, so the change is made where the code is.
  const phrases = [...new Set((String(instruction).match(/"([^"\n]{8,140})"/g) || []).map((item) => item.slice(1, -1).trim()))].slice(0, 30);
  const where = phrases.length >= 2 ? [...ownedFiles, ...sharedFiles].map((file) => {
    const found = phrases.filter((phrase) => typeof file.content === 'string' && file.content.includes(phrase)).length;
    return found ? { path: file.path, found, editable: ownedFiles.some((item) => item.path === file.path) } : null;
  }).filter(Boolean).sort((x, y) => y.found - x.found).slice(0, 4).map((item) => `- ${item.path}: ${item.found} of ${phrases.length} texts${item.editable ? '' : ' (read-only: only use it)'}`).join('\n') : '';
  const parts = [
    aiAnswers ? 'AI ANSWER REQUIRED: the owner wants the website itself to show AI-generated content (for example a pop-up box that an AI fills in). The website already has a working assistant: window.VEAVE_AI.ask(question, { topic }) returns a Promise of a plain-text answer written from this website\'s own content. You MUST use it: at the moment the owner described (by default when the visitor clicks the button the owner named; but if the owner says the visitor first picks a tab or a topic and/or types a question and only then presses a submit button such as Explore, then picking a tab, picking a topic or typing must NOT start the AI and must NOT open the box: only that submit button does), open the pop-up box immediately (role="dialog", a loading line such as "Writing an answer for you…", a close button, Escape closes it), call window.VEAVE_AI.ask with a clear question (for example "Give a short, welcoming overview of the campus"), and show the answer in the box as plain text when it arrives. If the Promise fails or window.VEAVE_AI is missing, show a clear error line in the box (for example "The assistant could not answer right now. Please try again.") with a retry, never an invented answer. Do NOT write the generated content into the page as fixed text, and never call any other AI API or use any key.' : '',
    pictureOnly ? 'PICTURE-ONLY CHANGE: the owner only asked for pictures. Do NOT rewrite, shorten, reorder or remove any heading, paragraph, button, card, list item or section, and do not change any existing wording. Return small exact "patch" edits that add or swap <img> elements (or give an existing empty image box its picture). Every word that is on the page now must still be on it afterwards.' : '',
    limited ? 'TARGETED CHANGE: change ONLY what the instruction mentions. Every other section, heading, paragraph, button, card, list item and image on the page must stay word-for-word as it is now. Return small exact "patch" edits, not a rewritten page. If the instruction names a section or element, touch only that one.' : '',
    require('./templateValidationService').wantsRemoval(instruction, policy) ? 'REMOVAL: the owner wants something taken away. Delete it completely: the whole element (for a section, its entire <Section>...</Section> block, not only its words), the data, state and handlers that only it used, the imports nothing uses any more, and every link, menu item or button that pointed to it. Do not leave an empty box, a blank gap, a placeholder, or a link to something that is gone. Do not replace it with other content unless asked, and do not touch the sections that were not named.' : '',
    siteContext ? websiteBlock({ ...siteContext, page, mode }) : '',
    siteContext?.rules || '',
    taskContext || '',
    `PAGE: ${page.name} (route ${page.route}, component ${page.componentPath})${page.description ? `\nPurpose: ${page.description}` : ''}`,
    otherPages.length ? `OTHER PAGES (do not repeat their content; they are not part of this change):\n${otherPages.map((other) => `- ${other.name} (${other.route})${other.description ? `: ${other.description}` : ''}`).join('\n')}` : '',
    `${siteWide ? 'FILES YOU MAY CHANGE (this instruction is about the whole website, so shared components, shared data, src/data/site.js and index.html are included)' : 'FILES YOU MAY CHANGE'}:\n${ownedFiles.map((file) => fence(file.path, file.content)).join('\n\n')}`,
    frameFiles.length ? `SITE IDENTITY CHANGE: the page now speaks for a different organisation, so the site's frame must say the same. Among the files above, update ${frameFiles.join(', ')}: the brand or organisation name, the tagline, the header and menu wording, the footer text and the contact details, to match this page's new subject. Keep their structure, styling, links, routes and behaviour exactly as they are, and change nothing else in them.` : '',
    sharedFiles.length ? `READ-ONLY CONTEXT (shared components you may use; do not change them):\n${sharedFiles.map((file) => fence(file.path, file.content, SHARED_SOURCE_LIMIT)).join('\n\n')}` : '',
    usageBlock || '',
    attachments.length ? photoBlock(attachments) : '',
    attachments.length && require('./templateValidationService').AUTO_PLACE.test(String(instruction || '')) ? AUTO_PLACE_RULES : '',
    entityBlock ? `${entityBlock}` : '',
    require('../context/untrustedText').asData(researchBlock),
    sectionFiles.length ? `THE TICKED SECTION IS SHOWN BY THESE FILES (they are listed under FILES YOU MAY CHANGE; other pages may use them too): ${sectionFiles.join(', ')}.\nChange the section by changing what those files hold: write the new RECORDS in the data file(s) (keep each export's name, the field names the page reads such as id, title, price, beds, type, image, and keep an id on every record) and change the card component to show them. The page file (${page.componentPath}) belongs to the sections the owner did NOT tick: they stay exactly as they are; do not rename its variables (results, listings, filters ...) and do not change its headings or counts. Its filter, sorting and search code is not a section: when the new records have other fields, change that code (and only that code) so it reads the new fields, so every record is still shown. A page whose records changed still reads them through the same names.` : '',
    where ? `WHERE THE TEXT THE OWNER IS LOOKING AT IS WRITTEN IN THE CODE (the section content quoted in the instruction was found in these files; the code that produces what the owner sees, and so the code to change, is there):\n${where}` : '',
    policy ? require('../ai/intentUnderstandingService').planBlock(intent, policy) : '',
    conversionBlock || '',
    workList.length ? `WORK LIST (made from this page for the instruction below; do EVERY item, in order, and before you answer check each item against your code: an item that is not done means the work is not done):\n${require('./templateWorkList').asText(workList)}` : '',
    // Material the owner chose from a document: the writer's source, kept apart from the instruction so that checks of "what was asked" never demand it word for word.
    sourceMaterial ? (/\[from https?:/.test(sourceMaterial) ? require('../context/untrustedText').asData(String(sourceMaterial).trim()) : String(sourceMaterial).trim()) : '', // read from a website
    `USER INSTRUCTION:\n${String(instruction).trim()}`
  ];
  if (repair) {
    parts.push(`YOUR PREVIOUS ANSWER WAS REJECTED. Fix exactly these problems and nothing else:\n${repair.diagnostics.map((item) => `- ${item}`).join('\n')}`);
    const shown = new Map(ownedFiles.map((file) => [file.path, file.content]));
    const sameAsShown = (repair.candidate || []).every((file) => shown.get(file.path) === file.content);
    if (repair.restart && repair.candidate?.length) {
      // The answer changed what it had to keep: it is thrown away and the change is made again on the ORIGINAL files shown above.
      parts.push(`The files under FILES YOU MAY CHANGE above are the ORIGINAL files, as they are on the website now. Make the change again on THEM (patches must match their text) and copy every part you must not change exactly from them. Your rejected version, for reference only (do not patch it):\n${repair.candidate.map((file) => fence(file.path, file.content)).join('\n\n')}`);
    } else if (repair.candidate?.length && !sameAsShown) {
      parts.push(`YOUR PREVIOUS VERSION OF THE FILES (the starting point for the fix):\n${repair.candidate.map((file) => fence(file.path, file.content)).join('\n\n')}`);
    } else if (repair.candidate?.length) {
      parts.push('YOUR PREVIOUS VERSION OF THE FILES is what is shown under FILES YOU MAY CHANGE above: it is the starting point for the fix (patches must match its text).');
    }
    parts.push('Return the corrected files. The original instruction above still applies in full.');
  }
  return [{ role: 'system', content: system }, { role: 'user', content: parts.filter(Boolean).join('\n\n') }];
}

/** Writing a page for the planned website: the template's wording and pictures are placeholders, not content to keep. */
const WEBSITE_RULE_1 = `1. Write this page for the website described in the WEBSITE BRIEF and the WEBSITE PLAN. The template's existing text, headings, labels, calls to action, sample data and pictures belong to a different kind of website: REPLACE them with content for this website. Keep the layout structure, the Section / SectionHeading / Container pattern, the shared components and the design tokens; the arrangement of each section follows its content (see CONTENT ARCHITECTURE when it is given). Remove sections that do not belong and build the sections this page needs (see THIS PAGE IN THE PLAN). Never invent facts: no statistics, rankings, accreditation, fees, dates, names of people or achievements. Where a detail is not known, leave it out or write general, truthful wording without numbers or names (for example "a range of programmes" instead of "12 programmes"); never a placeholder, a stand-in entry or "details will be confirmed". NEVER use square-bracket placeholders, lorem ipsum, "insert ... here", "coming soon" filler, or another organisation's name: every section must be complete, meaningful content, and every page uses the one website name given in the plan.`;
const WEBSITE_RULE_6 = `6. Images: do not keep the template's own pictures (/images/hero.svg, /images/card-1.svg, /images/card-2.svg, /images/card-3.svg): they show a different kind of website. Use the photos the user uploaded (listed under USER PHOTOS) where given, then the pictures made for this page (listed under PICTURES MADE FOR THIS PAGE); only when neither exists use the neutral photo slots /images/slot-hero.svg, /images/slot-1.svg, /images/slot-2.svg or /images/slot-3.svg ONLY when the page's own template layout needs a frame there; otherwise draw no frame and use the image-free arrangement of the section (never a placeholder picture in a layout the research planned: those sections say whether they have pictures). Never invent image links, and never draw fake logos, certificates, seals or badges.`;

function rulesFor(mode) {
  if (mode !== 'website') return RULES;
  return RULES.replace(/^1\. .*$/m, WEBSITE_RULE_1).replace(/^6\. .*$/m, WEBSITE_RULE_6);
}

/** The instruction is about the whole website: shared parts may change, so the brand and content are consistent everywhere. */
const SITE_WIDE_RULES = `You change an existing React + Vite + Tailwind website. The user's instruction is about the WHOLE website (or about a shared part such as the menu, footer, logo or a shared component), so it must be applied in every place it appears.

RULES:
1. Carry out the instruction fully and literally. If it says to remove something (for example rentals, a section, a tab, a brand name), remove it from every file you may change: page text, shared components, menus, footer, data files, site name, tagline, contact details, page title and descriptions, and the logic that supported it (tabs, filters, links). Leave no word of the removed subject behind, and no link that points to something that no longer exists.
2. If it gives a new subject or brand, rewrite the old subject everywhere (logo text, site data in src/data/site.js, navigation labels, footer, calls to action, index.html title and description) with content for the new subject. Menu links must lead to real routes or to existing on-page sections (use ids and /#id links).
3. You may change ONLY the files listed under "FILES YOU MAY CHANGE", and create NEW files under src/components/ or src/data/. Do not touch src/App.jsx, src/main.jsx, src/index.css, package.json, the config files or the other pages' component files. Keep every route working.
4. Keep every default export and name. Keep every import valid: import only files that exist or that you create, and only packages already used in the project. Remove imports you no longer use.
5. Keep the design system (semantic colours, fonts, Section / SectionHeading / Container) and a layout that works from 375px to 1440px, except that an exact colour, size or font the owner named is applied exactly as named, never replaced by the nearest design token.
6. Images: use only the photos the user uploaded, verified image URLs given below, or images already in the project. Never invent image links.
7. Prefer small exact "patch" edits (a unique search block copied from the code shown); return a complete file with "modify" when you rewrite it substantially.
8. Never invent facts: no statistics, rankings, fees, dates, phone numbers, emails, names of people. Where a fact is not known, leave it out (or use general wording that claims nothing specific); never a placeholder or a stand-in entry.
9. LINKS MUST KEEP WORKING: when you change the records of a data file (new ids / slugs), update EVERY link to them in the files you may change (src/data/site.js menu and footer, pages, cards, buttons) to an id / slug that exists, or keep the old id of a record. A link such as /listings/k-1001 to a record that no longer exists opens a "not found" page. Check every menu, footer, card and button link before you answer.
10. NO DUPLICATE SECTIONS: each section appears once; never render the same section (same title) twice.`;

module.exports = { buildPageMessages, RULES, rulesFor, SITE_WIDE_RULES, OWNED_FILE_LIMIT, taskContextBlock };
