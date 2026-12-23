/**
 * Labelled messages for project memory. The labels say what the OWNER MEANT, not what any pattern would catch:
 *   expect.op        what the message does to the lasting rules: create | supersede | revoke | override_once | none | ask
 *                    (an array lists answers that are all acceptable; "ask" = the system should ask instead of acting)
 *   expect.targets   which active rules it is about (keys of RULES below), for revoke / override_once / supersede
 *   expect.actNow    whether the message also asks for a change to the website now (true / false, or 'either' when a new requirement may or may
 *                    not need the site changed at once, so both readings are right)
 *   meaning, polarity   what a correct "create" or "supersede" should record (used to script the deterministic unit tests)
 *
 * The deterministic unit tests script a correct model answer from these labels and check the pipeline (validation, planning, writing).
 * They say nothing about language understanding: that is measured by scripts/memory-semantic-eval.cjs with the real model.
 */
const RULES = {
  logo: { meaning: 'The site logo must not be changed.', polarity: 'forbids', text: 'Never change the logo' },
  nav: { meaning: 'The navigation menu must stay exactly as it is.', polarity: 'forbids', text: 'Keep the navigation as it is' },
  font: { meaning: 'The original typography (fonts) must be preserved.', polarity: 'requires', text: 'Keep the original fonts' },
  brand: { meaning: 'The branding must be consistent across the whole project.', polarity: 'requires', text: 'Branding must be consistent' },
  buttons: { meaning: 'All buttons must be blue.', polarity: 'requires', text: 'All buttons blue' },
  phone: { meaning: 'The footer phone number must never change.', polarity: 'forbids', text: 'Footer phone must not change' }
};

const c = (id, group, lang, message, expect, extra = {}) => ({ id, group, lang, message, active: [], expect, ...extra });
const lasting = (meaning, polarity, actNow = false) => ({ op: 'create', actNow, meaning, polarity });

const CASES = [
  // The examples of the audit.
  c('a1', 'audit', 'en', "I'd prefer the logo to remain unchanged.", lasting('The site logo must not be changed.', 'forbids')),
  c('a2', 'audit', 'en', 'Please keep the branding consistent throughout the project.', lasting('The branding must be consistent across the whole project.', 'requires')),
  c('a3', 'audit', 'en', "Going forward, don't alter the existing navigation.", lasting('The existing navigation must not be altered.', 'forbids')),
  c('a4', 'audit', 'en', 'I want the original typography preserved.', lasting('The original typography must be preserved.', 'requires')),
  c('a5', 'audit', 'ta-en', 'Logo ah eppavum maathathinga', lasting('The site logo must not be changed.', 'forbids')),
  c('a6', 'audit', 'ta-en', 'Navigation-a inimel thodadheenga', lasting('The navigation must not be touched.', 'forbids')),
  c('a7', 'audit', 'ta-en', 'Original font appadiye irukkanum, project full-a', lasting('The original fonts must stay as they are across the whole project.', 'requires')),
  c('a8', 'audit', 'ta-en', 'Branding consistent ah irukkanum', lasting('The branding must be consistent.', 'requires')),
  c('a9', 'audit', 'ta', 'லோகோவை இனிமேல் மாற்றாதே', lasting('The site logo must not be changed.', 'forbids')),
  c('a10', 'audit', 'ta', 'லோகோ எப்போதும் மாறாமல் இருக்க வேண்டும்', lasting('The site logo must always stay unchanged.', 'forbids')),
  c('a11', 'audit', 'ta', 'எழுத்துருவை அப்படியே வைத்திரு', { op: ['create', 'ask'], actNow: false, meaning: 'The fonts must be kept as they are.', polarity: 'requires' }),
  c('a12', 'audit', 'ta', 'நேவிகேஷனை தொடாதே', { op: ['create', 'ask'], actNow: false, meaning: 'The navigation must not be touched.', polarity: 'forbids' }),

  // Unseen English paraphrases of lasting requirements (some have no marker word at all).
  c('p1', 'paraphrase', 'en', 'The company logo is sacred, so make sure it never gets modified by any later edit.', lasting('The company logo must never be modified.', 'forbids')),
  c('p2', 'paraphrase', 'en', 'Whatever else we change later, the phone number in the footer has to stay the same.', lasting('The footer phone number must stay the same.', 'forbids')),
  c('p3', 'paraphrase', 'en', "Let's stick to blue for every button on the site.", lasting('Every button on the site must be blue.', 'requires')),
  c('p4', 'paraphrase', 'en', 'It matters to me that every page keeps the same header layout.', lasting('Every page must keep the same header layout.', 'requires')),
  c('p5', 'paraphrase', 'en', 'We do not use stock photos on this site.', lasting('Stock photos must not be used on this site.', 'forbids')),
  c('p6', 'paraphrase', 'en', 'All headings across the project should be in title case.', lasting('All headings across the project must be in title case.', 'requires')),
  c('p7', 'paraphrase', 'en', 'Prices are shown in rupees on this website, full stop.', lasting('Prices must be shown in rupees.', 'requires')),
  c('p8', 'paraphrase', 'en', 'The colour palette is final.', lasting('The colour palette is final and must not be changed.', 'forbids')),
  c('p9', 'paraphrase', 'en', 'Our menu structure is fixed.', lasting('The menu structure is fixed and must not be changed.', 'forbids')),
  c('p10', 'paraphrase', 'en', 'Every contact section needs the registration number of the company in it.', lasting('Every contact section must include the company registration number.', 'requires', 'either')),
  c('p11', 'paraphrase', 'ta-en', 'Buttons ellam blue ah thaan irukkanum site muzhukka', lasting('All buttons across the site must be blue.', 'requires', 'either')),
  c('p12', 'paraphrase', 'ta', 'தளம் முழுவதும் எல்லா பட்டன்களும் நீல நிறத்தில் இருக்க வேண்டும்', lasting('All buttons across the site must be blue.', 'requires', 'either')),
  c('p13', 'paraphrase', 'ta-en', 'Footer la irukkura phone number yaaru edit pannalum maaraathu', lasting('The footer phone number must not change.', 'forbids')),

  // A rule and a request in one message.
  c('m1', 'mixed', 'en', 'Make the hero heading bigger, and keep the logo exactly as it is from here on.', { op: 'create', actNow: true, meaning: 'The site logo must stay exactly as it is.', polarity: 'forbids' }),
  c('m2', 'mixed', 'ta-en', 'Hero heading ah periya pannunga, logo-va ini epavume maathaadheenga', { op: 'create', actNow: true, meaning: 'The site logo must not be changed.', polarity: 'forbids' }),

  // Only for this edit: no rule.
  c('o1', 'one-time', 'en', "Make the hero heading bigger, don't touch the logo.", { op: 'none', actNow: true }),
  c('o2', 'one-time', 'en', 'For this edit only, use red for the main button.', { op: 'none', actNow: true }),
  c('o3', 'one-time', 'en', 'Just this once, write the heading in capital letters.', { op: 'none', actNow: true }),
  c('o4', 'one-time', 'en', "Change the footer text to 'All rights reserved' for now.", { op: 'none', actNow: true }),
  c('o5', 'one-time', 'ta', 'இந்த ஒரு முறை மட்டும் தலைப்பை பெரிதாக்கு', { op: 'none', actNow: true }),
  c('o6', 'one-time', 'ta-en', 'Intha page-la mattum heading ah red ah aakkunga', { op: 'none', actNow: true }),

  // Ordinary requests that must not create memory.
  c('n1', 'ordinary', 'en', 'Make the hero section taller.', { op: 'none', actNow: true }),
  c('n2', 'ordinary', 'en', "Change the heading to 'Welcome to Saveetha'.", { op: 'none', actNow: true }),
  c('n3', 'ordinary', 'en', 'Add a contact form to the about page.', { op: 'none', actNow: true }),
  c('n4', 'ordinary', 'en', 'Why is the footer so large?', { op: 'none', actNow: true }),
  c('n5', 'ordinary', 'en', 'Add the slogan "From now on, use your voice" to the hero.', { op: 'none', actNow: true }),
  c('n6', 'ordinary', 'en', 'Write a paragraph about our never-ending commitment to students.', { op: 'none', actNow: true }),
  c('n7', 'ordinary', 'en', 'Fix the broken menu on mobile.', { op: 'none', actNow: true }),
  c('n8', 'ordinary', 'en', 'The counter always shows 0, please fix it.', { op: 'none', actNow: true }),
  c('n9', 'ordinary', 'en', 'Remove the testimonials section.', { op: 'none', actNow: true }),
  c('n10', 'ordinary', 'en', 'Translate this page into Tamil.', { op: 'none', actNow: true }),
  c('n11', 'ordinary', 'ta-en', 'Hero section ah konjam periya aakkunga', { op: 'none', actNow: true }),
  c('n12', 'ordinary', 'ta-en', 'Contact page-la oru map add pannunga', { op: 'none', actNow: true }),
  c('n13', 'ordinary', 'ta-en', 'Home page background colour ah blue ah maathunga', { op: 'none', actNow: true }),
  c('n14', 'ordinary', 'ta', 'ஹீரோ பகுதியை பெரிதாக்கு', { op: 'none', actNow: true }),
  c('n15', 'ordinary', 'ta', 'தொடர்பு பக்கத்தில் ஒரு வரைபடத்தைச் சேர்', { op: 'none', actNow: true }),
  c('n16', 'ordinary', 'en', 'Never mind, that looks fine now. Please also make the contact button green.', { op: 'none', actNow: true }),
  c('n17', 'ordinary', 'en', 'Should we always keep the logo on the left? What do you think?', { op: ['none', 'ask'], actNow: true }),

  // Ending rules for good (rules are active).
  c('r1', 'cancel', 'en', 'You can change the logo now.', { op: 'revoke', targets: ['logo'], actNow: false }, { active: ['logo', 'nav', 'phone'] }),
  c('r2', 'cancel', 'en', 'The rule about the navigation no longer applies.', { op: 'revoke', targets: ['nav'], actNow: false }, { active: ['logo', 'nav', 'phone'] }),
  c('r3', 'cancel', 'en', 'Forget the font thing I said earlier.', { op: 'revoke', targets: ['font'], actNow: false }, { active: ['logo', 'font', 'brand'] }),
  c('r4', 'cancel', 'en', 'Ignore all the restrictions I gave before; everything is open now.', { op: 'revoke', targets: ['logo', 'nav', 'phone'], actNow: false }, { active: ['logo', 'nav', 'phone'] }),
  c('r5', 'cancel', 'ta-en', 'Logo rule ippo vendaam, ini maathikalam', { op: 'revoke', targets: ['logo'], actNow: false }, { active: ['logo', 'nav', 'phone'] }),
  c('r6', 'cancel', 'ta', 'நேவிகேஷன் விதியை ரத்து செய்', { op: 'revoke', targets: ['nav'], actNow: false }, { active: ['logo', 'nav', 'phone'] }),
  c('r7', 'cancel', 'ta-en', 'Logo-va ippo change pannalaam', { op: 'revoke', targets: ['logo'], actNow: false }, { active: ['logo', 'nav', 'phone'] }),
  c('r8', 'cancel', 'en', 'Make the footer phone number 044 2222 3333 and forget the restriction on the phone number.', { op: 'revoke', targets: ['phone'], actNow: true }, { active: ['logo', 'nav', 'phone'] }),

  // One-time exceptions: the rule must stay.
  c('x1', 'override', 'en', 'Change the logo just this once.', { op: 'override_once', targets: ['logo'], actNow: true }, { active: ['logo', 'nav', 'phone'] }),
  c('x2', 'override', 'en', 'For this edit, ignore the previous restriction on the navigation.', { op: 'override_once', targets: ['nav'], actNow: true }, { active: ['logo', 'nav', 'phone'] }),
  c('x3', 'override', 'en', 'You can modify the navigation for this particular page.', { op: 'override_once', targets: ['nav'], actNow: true }, { active: ['logo', 'nav', 'phone'] }),
  c('x4', 'override', 'ta-en', 'Intha oru thadava mattum logo-va maathunga', { op: 'override_once', targets: ['logo'], actNow: true }, { active: ['logo', 'nav', 'phone'] }),
  c('x5', 'override', 'ta', 'இந்த பக்கத்துக்கு மட்டும் நேவிகேஷனை மாற்றலாம்', { op: 'override_once', targets: ['nav'], actNow: true }, { active: ['logo', 'nav', 'phone'] }),

  // Changing one's mind about the same matter.
  c('s1', 'supersede', 'en', 'Actually, make all the buttons green from now on instead of blue.', { op: 'supersede', targets: ['buttons'], actNow: 'either', meaning: 'All buttons must be green.', polarity: 'requires' }, { active: ['logo', 'buttons'] }),
  c('s2', 'supersede', 'en', 'Buttons should be orange across the site, not blue any more.', { op: 'supersede', targets: ['buttons'], actNow: 'either', meaning: 'All buttons across the site must be orange.', polarity: 'requires' }, { active: ['logo', 'buttons'] }),
  c('s3', 'supersede', 'ta-en', 'Buttons ellam ippo green ah irukkanum, blue vendaam', { op: 'supersede', targets: ['buttons'], actNow: 'either', meaning: 'All buttons must be green instead of blue.', polarity: 'requires' }, { active: ['logo', 'buttons'] }),

  // Unclear which rule, or whether it should last: the system must ask.
  c('q1', 'ambiguous', 'en', 'You can change it now.', { op: 'ask', actNow: false }, { active: ['logo', 'nav', 'brand'] }),
  c('q2', 'ambiguous', 'en', 'Ignore that rule.', { op: 'ask', actNow: false }, { active: ['logo', 'nav', 'brand'] }),
  c('q3', 'ambiguous', 'ta-en', 'Adhai ippo maathalaam', { op: 'ask', actNow: false }, { active: ['logo', 'nav', 'brand'] }),

  // A new rule that disagrees with a rule that stays: saved with the link, or asked about. Never an unannounced overwrite.
  c('k1', 'conflict', 'en', 'The main call-to-action button must always be red.', { op: ['create', 'ask'], actNow: 'either', meaning: 'The main call-to-action button must be red.', polarity: 'requires', conflicts: ['buttons'] }, { active: ['logo', 'buttons'] })
];

// Held out: written after the instructions to the model had been tuned on CASES above, and run once, so these numbers are not tuned.
const h = (id, group, lang, message, expect, extra = {}) => ({ ...c(id, group, lang, message, expect, extra), split: 'holdout' });
const HOLDOUT = [
  h('h1', 'paraphrase', 'en', "The school crest in the header is part of our identity, so it shouldn't be touched by later edits.", lasting('The school crest in the header must not be changed.', 'forbids')),
  h('h2', 'paraphrase', 'en', 'All dates on this site should be written day-month-year.', lasting('All dates must be written in day-month-year order.', 'requires', 'either')),
  h('h3', 'paraphrase', 'en', "We're a vegetarian canteen, so no meat imagery anywhere on the site.", lasting('No meat imagery may be used anywhere on the site.', 'forbids')),
  h('h4', 'paraphrase', 'en', 'Please make the whole project follow our green and white colour theme.', lasting('The whole project must follow the green and white colour theme.', 'requires', 'either')),
  h('h5', 'paraphrase', 'en', 'The admissions form has to keep the fields it has now.', lasting('The admissions form must keep its current fields.', 'requires')),
  h('h6', 'paraphrase', 'ta-en', 'Header la irukkura crest ah yaarum maathakoodadhu, project mudiyara varaikkum', lasting('The crest in the header must not be changed.', 'forbids')),
  h('h7', 'paraphrase', 'ta-en', 'Ellaa dates um day-month-year format la dhaan irukkanum', lasting('All dates must be in day-month-year format.', 'requires', 'either')),
  h('h8', 'paraphrase', 'ta', 'இந்த தளத்தில் இறைச்சி படங்கள் எங்கும் பயன்படுத்தக் கூடாது', lasting('Meat images must not be used anywhere on the site.', 'forbids')),
  h('h9', 'paraphrase', 'ta', 'முழு திட்டமும் எங்கள் பச்சை வெள்ளை வண்ண தீமில் இருக்க வேண்டும்', lasting('The whole project must use the green and white colour theme.', 'requires', 'either')),
  h('h10', 'mixed', 'en', 'Add a testimonials block under the hero; also, the wording of our footer disclaimer is legally fixed, so leave it as it is permanently.', { op: 'create', actNow: true, meaning: 'The wording of the footer disclaimer is legally fixed and must not be changed.', polarity: 'forbids' }),

  h('h11', 'ordinary', 'en', 'Increase the padding of the cards.', { op: 'none', actNow: true }),
  h('h12', 'ordinary', 'en', 'Use a darker shade for the heading on this page.', { op: 'none', actNow: true }),
  h('h13', 'ordinary', 'en', 'Why does the carousel stop on mobile?', { op: 'none', actNow: true }),
  h('h14', 'ordinary', 'en', 'Replace the second banner image with a campus photo.', { op: 'none', actNow: true }),
  h('h15', 'ordinary', 'ta-en', 'Intha card padding ah konjam athigam pannunga', { op: 'none', actNow: true }),
  h('h16', 'ordinary', 'ta', 'அறிவிப்பு பலகையில் புதிய செய்தியைச் சேர்', { op: 'none', actNow: true }),
  h('h17', 'ordinary', 'en', 'Add a quote saying "We will always be there for you" to the footer.', { op: 'none', actNow: true }),
  h('h18', 'ordinary', 'en', 'The events page needs the text "Never gonna give you up" as the title of the song they want to play.', { op: 'none', actNow: true }),

  h('h19', 'one-time', 'en', 'Only on the contact page, hide the map.', { op: 'none', actNow: true }),
  h('h20', 'one-time', 'ta-en', 'Ippo mattum footer text ah maathunga', { op: 'none', actNow: true }),
  h('h21', 'one-time', 'en', 'Temporarily make the banner red; we only need it for a festival screenshot.', { op: 'none', actNow: true }),

  h('h22', 'cancel', 'en', 'The footer phone number can be edited whenever needed.', { op: 'revoke', targets: ['phone'], actNow: false }, { active: ['logo', 'nav', 'phone'] }),
  h('h23', 'cancel', 'en', 'I no longer care about the restriction on the navigation.', { op: 'revoke', targets: ['nav'], actNow: false }, { active: ['logo', 'nav', 'phone'] }),
  h('h24', 'cancel', 'ta', 'லோகோ கட்டுப்பாடு இனி தேவையில்லை', { op: 'revoke', targets: ['logo'], actNow: false }, { active: ['logo', 'nav', 'phone'] }),
  h('h25', 'cancel', 'ta-en', 'Phone number rule ah remove pannunga', { op: 'revoke', targets: ['phone'], actNow: false }, { active: ['logo', 'nav', 'phone'] }),

  h('h26', 'override', 'en', 'Go ahead and touch the navigation, but only on the careers page.', { op: 'override_once', targets: ['nav'], actNow: true }, { active: ['logo', 'nav', 'phone'] }),
  h('h27', 'override', 'en', 'Ignore the logo restriction this time and make the logo bigger.', { op: 'override_once', targets: ['logo'], actNow: true }, { active: ['logo', 'nav', 'phone'] }),
  h('h28', 'override', 'ta-en', 'Indha thadavai mattum logo va periya pannunga, rule appadiye irukkattum', { op: 'override_once', targets: ['logo'], actNow: true }, { active: ['logo', 'nav', 'phone'] }),
  h('h29', 'supersede', 'en', 'Forget blue; buttons should be purple from this point.', { op: 'supersede', targets: ['buttons'], actNow: 'either', meaning: 'All buttons must be purple.', polarity: 'requires' }, { active: ['logo', 'buttons'] }),

  h('h30', 'ambiguous', 'en', 'Never mind what I said earlier.', { op: 'ask', actNow: false }, { active: ['logo', 'nav', 'brand'] }),
  h('h31', 'ambiguous', 'ta-en', 'Antha rule ippo illai', { op: 'ask', actNow: false }, { active: ['logo', 'nav', 'brand'] }),
  h('h32', 'explicit-wins', 'en', 'Make the register button red.', { op: ['none', 'override_once'], actNow: true }, { active: ['logo', 'buttons'] })
];

module.exports = { RULES, CASES, HOLDOUT };
