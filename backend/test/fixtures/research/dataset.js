/**
 * Labelled requests for the research decision. The labels say what the owner's RESULT needs, not what any wording would trigger:
 *   expect.content  true when the result needs NEW facts from outside the project (research, verification); false when the page, the project
 *                   or what the owner supplied already holds everything; 'any' when both readings are reasonable (not scored)
 *   expect.images   true when photographs must be found outside the project; false otherwise ('any' = not scored)
 * `context.summary` is what the page already contains; `attachments` says the owner supplied files.
 * The deterministic tests script a correct model answer from these labels and check the pipeline; the real-model evaluation
 * (scripts/research-policy-eval.cjs) measures whether the model reads them right. DEV was used while building; HOLDOUT was written afterwards.
 */
const PAGE = 'the About page with the sections: Hero; Introduction (a paragraph); Programmes (cards); Faculty (cards with names); Admissions steps; Contact';
const NEW = 'no website yet: this is a new website';

const c = (id, group, lang, message, content, images, extra = {}) => ({ id, group, lang, message, expect: { content, images }, context: { summary: PAGE, ...(extra.context || {}) }, workflow: extra.workflow || 'template-page', split: extra.split || 'dev' });
const h = (id, group, lang, message, content, images, extra = {}) => c(id, group, lang, message, content, images, { ...extra, split: 'holdout' });

const DEV = [
  // Existing content: no research of either kind, even when an organisation is named
  c('e1', 'existing', 'en', 'Improve this paragraph so it reads better.', false, false),
  c('e2', 'existing', 'en', 'Tighten up the introduction text of this page.', false, false),
  c('e3', 'existing', 'en', 'The intro is clumsy; please polish the wording.', false, false),
  c('e4', 'existing', 'en', 'Rewrite the first programme card so it sounds friendlier.', false, false),
  c('e5', 'existing', 'en', 'Turn the list of programmes on this page into cards.', false, false),
  c('e6', 'existing', 'en', 'Put the existing admissions steps into a timeline layout.', false, false),
  c('e7', 'existing', 'en', 'Make the tone of this page more formal.', false, false),
  c('e8', 'existing', 'en', 'Use warmer, simpler language throughout this page.', false, false),
  c('e9', 'existing', 'en', 'Improve the wording of the Saveetha Medical College introduction without changing the facts.', false, false),
  c('e10', 'existing', 'en', 'Shorten the Saveetha Medical College description in the hero to two lines.', false, false),
  c('e11', 'existing', 'en', 'Translate this page into Tamil.', false, false),
  c('e12', 'existing', 'en', 'Rename the Faculty section to "Our Teachers".', false, false),
  c('e13', 'existing', 'en', 'Change the order of the cards so the newest programme comes first.', false, false),
  // Supplied context
  c('s1', 'supplied', 'en', 'Rewrite the About page for Saveetha Medical College using this text: "Founded in 1996, the college trains 1,200 students across 14 departments and runs its own teaching hospital."', false, false),
  c('s2', 'supplied', 'en', 'Write a short welcome paragraph for the hero. It is a friendly place where learners feel at home.', false, false),
  // Moving and placing pictures that already exist
  c('p1', 'placement', 'en', 'Move the picture to the right of the text.', false, false),
  c('p2', 'placement', 'en', 'Make the hero photo fill the full width.', false, false),
  c('p3', 'placement', 'en', 'Swap the order of the two photos in the gallery.', false, false),
  c('p4', 'placement', 'en', 'Replace the hero image with the photo I just uploaded.', false, false, { context: { summary: PAGE, attachments: true } }),
  c('p5', 'placement', 'en', 'Make the images in the gallery square and add rounded corners.', false, false),
  // Facts from outside
  c('f1', 'facts', 'en', 'Research Saveetha Medical College and add what you find about it.', true, false),
  c('f2', 'facts', 'en', 'Find out about Riverside Dental Clinic and write up its services.', true, false),
  c('f3', 'facts', 'en', 'Look up the real fees of the courses at Meadow Valley Institute and list them.', true, false),
  c('f4', 'facts', 'en', 'Rewrite this About page using accurate information about Anna University.', true, false),
  c('f5', 'facts', 'en', 'Rewrite the history section with the real history of Loyola College.', true, false),
  c('f6', 'facts', 'en', 'Add the real names and designations of the leadership of Saveetha Medical College to the Faculty section.', true, false),
  c('f7', 'verify', 'en', "Verify the university's statistics on this page against reliable sources.", true, false),
  c('f8', 'verify', 'en', 'Check that the enrolment numbers on this page are correct.', true, false),
  // Photographs from outside
  c('i1', 'photos', 'en', 'Find relevant campus photographs for this page.', false, true),
  c('i2', 'photos', 'en', 'Add real photographs of the Saveetha campus to the gallery.', false, true),
  c('i3', 'photos', 'en', 'Replace the hero image with a good photograph of the university campus.', false, true),
  c('i4', 'photos', 'en', 'The hero picture looks dull. Find a better real photo of the main building.', false, true),
  // Both
  c('b1', 'both', 'en', 'Rewrite the About page for Saveetha Medical College and add campus images.', true, true),
  c('b2', 'both', 'en', 'Update this page with the real details of Anna University, and put real photographs of it in the gallery.', true, true),
  // New websites
  c('n1', 'new-site', 'en', 'Create the official website of Saveetha Medical College.', true, 'any', { workflow: 'site-create', context: { summary: NEW } }),
  c('n2', 'new-site', 'en', 'Build a one page personal blog with a dark theme and three sample posts about cycling.', false, false, { workflow: 'site-create', context: { summary: NEW } }),
  c('n3', 'new-site', 'en', 'Make a simple landing page for my bakery called Crumb & Co. We sell sourdough, croissants and coffee. Use warm colours.', false, 'any', { workflow: 'site-create', context: { summary: NEW } }),
  // Tamil and Tamil-English
  c('t1', 'multilingual', 'ta-en', 'Intha paragraph ah konjam nalla ezhuthunga', false, false),
  c('t2', 'multilingual', 'ta-en', 'Saveetha Medical College pathi web la theduni athoda details ah ezhuthunga', true, false),
  c('t3', 'multilingual', 'ta', 'ஹீரோ படத்தை இடது பக்கம் நகர்த்து', false, false),
  c('t4', 'multilingual', 'ta', 'வளாகத்தின் உண்மையான புகைப்படங்களைத் தேடி சேர்', false, true),
  c('t5', 'multilingual', 'ta', 'இந்த பத்தியின் மொழியை எளிமையாக்கு', false, false),
  c('t6', 'multilingual', 'ta-en', 'Campus oda real photos ah search panni gallery la podunga', false, true)
];

const HOLDOUT = [
  h('H1', 'existing', 'en', 'Can you make the Faculty section read more naturally? Keep the same people.', false, false),
  h('H2', 'existing', 'en', 'Split the long Programmes paragraph into a bullet list.', false, false),
  h('H3', 'existing', 'en', 'Rephrase the admissions heading so it is shorter and punchier.', false, false),
  h('H4', 'existing', 'en', 'This page names Anna University three times. Vary the phrasing so it does not repeat.', false, false),
  h('H5', 'existing', 'en', 'Group the programme cards under two headings: Undergraduate and Postgraduate (they are all already listed here).', false, false),
  h('H6', 'existing', 'en', 'Convert the Contact details into a card with icons.', false, false),
  h('H7', 'supplied', 'en', 'Write the About page for Saveetha Medical College from the brochure text I attached.', false, false, { context: { summary: PAGE, attachments: true } }),
  h('H8', 'placement', 'en', 'Crop the hero image so the building is centred and shrink it a little.', false, false),
  h('H9', 'placement', 'en', 'Put the gallery photos in a carousel.', false, false),
  h('H10', 'placement', 'en', 'Use the logo I uploaded in the header instead of the text title.', false, false, { context: { summary: PAGE, attachments: true } }),
  h('H11', 'facts', 'en', 'We need the actual list of departments and their heads at Saveetha Medical College, please look it up.', true, false),
  h('H12', 'facts', 'en', 'What is the real accreditation status of Meadow Valley Institute? Put it on the page.', true, false),
  h('H13', 'facts', 'en', 'Write the Admissions page for Anna University with the real application dates and eligibility.', true, false),
  h('H14', 'verify', 'en', 'Double-check the founding year and rankings mentioned in the hero against official sources.', true, false),
  h('H15', 'photos', 'en', 'Get some genuine photographs of the lecture halls and labs for the gallery.', false, true),
  h('H16', 'photos', 'en', 'Swap the stock-looking banner for a real picture of the Saveetha Medical College hospital.', false, true),
  h('H17', 'both', 'en', 'Fill this page with real, accurate content about Riverside Dental Clinic, including genuine photos of the clinic.', true, true),
  h('H18', 'new-site', 'en', 'Create a website for Anna University.', true, 'any', { workflow: 'site-create', context: { summary: NEW } }),
  h('H19', 'new-site', 'en', 'Build a portfolio site for me. Name: Divya Rao, photographer. Sections: about me, three galleries, contact form. Minimal black and white style.', false, 'any', { workflow: 'site-create', context: { summary: NEW } }),
  h('H20', 'multilingual', 'ta-en', 'Hero section la irukkura text ah chinna aakkunga', false, false),
  h('H21', 'multilingual', 'ta-en', 'Anna University pathi unmaiyana details web la paathu About page la ezhuthunga', true, false),
  h('H22', 'multilingual', 'ta', 'தொடர்பு பகுதியை அட்டைகளாக மாற்று', false, false),
  h('H23', 'multilingual', 'ta', 'பல்கலைக்கழகத்தின் உண்மையான புள்ளிவிவரங்களை இணையத்தில் சரிபார்', true, false),
  h('H24', 'multilingual', 'ta-en', 'Gallery ku real campus photos ah thedi add pannunga', false, true)
];

module.exports = { DEV, HOLDOUT, ALL: [...DEV, ...HOLDOUT] };
