/**
 * Sample content for every category: what a template shows when the website has nothing of its own to put in it yet. It reads as real
 * copy (so the section looks finished) and is ordinary text the owner edits. Pictures are named, not made: 'scene:N' and 'avatar:N' stand
 * for painted pictures, resolved by the preview (frontend) or when the section is inserted (resolveToken below).
 */
const { sceneFor } = require('../templateImageLayouts');

const AVATARS = [['#f2d6c0', '#b9785a'], ['#d8e6f2', '#5f86ad'], ['#e6dcf0', '#8a6bb0'], ['#d9ecd8', '#5f9a62'], ['#f6e4b8', '#c28f2c'], ['#f2cfd6', '#b45a6e']];
const uri = (svg) => `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
/** A painted portrait (soft background, head and shoulders): a valid picture to replace, never a grey box. */
function avatarFor(n) {
  const [back, front] = AVATARS[n % AVATARS.length];
  return uri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 500" preserveAspectRatio="xMidYMid slice"><rect width="400" height="500" fill="${back}"/><circle cx="200" cy="190" r="78" fill="${front}"/><path d="M40 500 C40 360 120 320 200 320 S360 360 360 500Z" fill="${front}"/></svg>`);
}
/** A painted street map for a contact section whose address is only a sample. */
function mapPicture() {
  return uri('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600" preserveAspectRatio="xMidYMid slice"><rect width="800" height="600" fill="#e8efe4"/><path d="M0 420 Q200 340 420 400 T800 330 V600 H0Z" fill="#cfe0ee"/><g stroke="#ffffff" stroke-width="18" fill="none"><path d="M-20 160 L820 260"/><path d="M180 -20 L260 620"/><path d="M560 -20 L500 620"/></g><g stroke="#f6f1e4" stroke-width="8" fill="none"><path d="M-20 330 L820 120"/><path d="M60 -20 L100 620"/></g><circle cx="400" cy="250" r="16" fill="#d9534f"/><circle cx="400" cy="250" r="6" fill="#fff"/></svg>');
}
const kindOf = (token) => /^(scene|avatar):(\d+)$/.exec(String(token || ''));
/** 'scene:3' / 'avatar:1' to a picture address; anything else is returned as it is. */
function resolveToken(token) {
  const m = kindOf(token);
  if (!m) return token;
  return m[1] === 'avatar' ? avatarFor(Number(m[2])) : sceneFor(Number(m[2]));
}

const LOREM = {
  about: 'We started with a simple idea: do the work properly and treat people well. Today we bring the same care to every project, large or small.',
  second: 'Our team combines experience with curiosity, so each client gets advice and results that fit their situation rather than a standard package.'
};

/** Sample content of a category; `site` gives the name and what the site says about itself. */
function defaultContent(category, site = {}) {
  const name = String(site.name || 'Your Business').trim();
  const about = String(site.description || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  const make = (extra) => ({ label: '', heading: '', eyebrow: '', text: '', text2: '', cta1: '', cta2: '', items: [], pictures: [], videos: [], ...extra });
  switch (category) {
    case 'intro':
      return make({ eyebrow: name, heading: `Welcome to ${name}`, text: about || 'A short, confident introduction: who you are, what you do and why it matters to the people reading this page.', cta1: 'Get started', cta2: 'Learn more',
        items: [{ stat: '10+', statLabel: 'Years of experience' }, { stat: '250+', statLabel: 'Projects delivered' }, { stat: '98%', statLabel: 'Happy clients' }, { stat: '24/7', statLabel: 'Support' }] });
    case 'about':
      return make({ eyebrow: 'About us', heading: `The story of ${name}`, text: about || LOREM.about, text2: LOREM.second, cta1: 'Meet the team',
        items: [{ kicker: '2014', title: 'We began', text: 'The first project, a small team and a clear idea of how to do things better.', stat: '10+', statLabel: 'Years of experience' }, { kicker: '2017', title: 'We grew', text: 'More clients came through recommendation, and the team doubled in size.', stat: '250+', statLabel: 'Projects delivered' },
          { kicker: '2020', title: 'We expanded', text: 'New services and a larger space let us take on bigger work without losing care.', stat: '98%', statLabel: 'Happy clients' }, { kicker: '2023', title: 'We refined', text: 'We simplified how we work so every client gets a clear plan and steady communication.', stat: '24/7', statLabel: 'Support' },
          { kicker: 'Today', title: 'We keep going', text: 'Still curious, still careful, and still glad when a client comes back.', stat: '4.9', statLabel: 'Average rating' }, { kicker: 'Next', title: 'What is next', text: 'Better tools, more ways to help and the same people you already know.', stat: '3', statLabel: 'New services' }] });
    case 'contact':
      return make({ eyebrow: 'Contact', heading: 'Get in touch', text: 'Tell us a little about what you need and we will reply within one working day.', cta1: 'Send message', email: 'hello@example.com', phone: '+1 (555) 010-0100', phoneHref: '+15550100100', address: '123 Example Street, Your City', hours: 'Monday to Friday, 9:00 to 17:00', addressIsReal: false,
        items: [{ title: 'Main office', text: '123 Example Street, Your City', sub: 'Monday to Friday, 9:00 to 17:00' }, { title: 'City studio', text: '45 Sample Avenue, Another City', sub: 'Tuesday to Saturday, 10:00 to 18:00' }, { title: 'Workshop', text: '8 Demo Road, Third Town', sub: 'By appointment' }] });
    case 'team':
      return make({ eyebrow: 'Our team', heading: 'The people behind the work', text: `Meet the people who make ${name} what it is.`,
        items: [['Alex Morgan', 'Founder and Director'], ['Priya Nair', 'Head of Operations'], ['Daniel Brooks', 'Lead Designer'], ['Sofia Alvarez', 'Client Manager'], ['Marcus Lee', 'Senior Consultant'], ['Hannah Weiss', 'Project Lead'], ['Omar Haddad', 'Specialist'], ['Chloe Martin', 'Coordinator']]
          .map(([title, sub], i) => ({ title, sub, text: 'Years of hands-on experience and a habit of asking the right question first.', image: `avatar:${i}` })) });
    case 'faqs':
      return make({ eyebrow: 'FAQs', heading: 'Questions, answered', text: 'The things people ask us most. Cannot find yours? Get in touch.',
        items: [['How do I get started?', 'Send us a short message. We will reply within one working day with the next steps.', 'Getting started'], ['What does it cost?', 'It depends on what you need. After a short conversation we give you a clear, fixed quote.', 'Pricing'], ['How long does it take?', 'Most projects take a few weeks. We agree the timeline with you before we begin.', 'Getting started'],
          ['Can I change my mind later?', 'Yes. Small changes are part of the process, and we explain the effect of bigger ones before going ahead.', 'Working together'], ['Do you offer support afterwards?', 'Yes. We stay available after delivery and are happy to help with updates.', 'Working together'], ['How can I pay?', 'We accept bank transfer and the usual cards. Details are on every quote.', 'Pricing'],
          ['Where are you based?', 'You can find our address and opening hours on the contact page.', 'Getting started'], ['Can I see examples?', 'Of course. Ask us and we will share relevant work.', 'Working together']].map(([title, text, sub]) => ({ title, text, sub })) });
    case 'products':
      return make({ eyebrow: 'Shop', heading: 'Our products', text: 'A few things we are proud of, made with care and ready when you are.', cta1: 'View all',
        items: [['Signature collection', 'Best seller', '$48'], ['Everyday essential', 'New', '$32'], ['Limited edition', 'Limited', '$65'], ['Starter set', 'Bundle', '$54'], ['Classic', 'Popular', '$40'], ['Premium', 'Premium', '$89'], ['Seasonal pick', 'Seasonal', '$36'], ['Gift box', 'Gift', '$58']]
          .map(([title, sub, price], i) => ({ title, sub, price, text: 'A short description of what it is, who it is for and what makes it special.', cta: 'View product', image: `scene:${i}` })) });
    case 'services':
      return make({ eyebrow: 'Services', heading: 'What we can do for you', text: 'Clear services with clear outcomes. Pick what you need or combine them.', cta1: 'Book a call',
        items: [['Consultation', 'From $90', 'A focused session to understand your goals and agree a plan.'], ['Design', 'From $450', 'Thoughtful, practical design that fits how you work.'], ['Delivery', 'From $900', 'We handle the details so you do not have to.'], ['Support', 'From $60 / month', 'Ongoing help, updates and quick answers.'], ['Training', 'From $200', 'Hands-on sessions so your team can carry on confidently.'], ['Audit', 'From $300', 'A careful review with clear, prioritised recommendations.'], ['Strategy', 'From $600', 'A roadmap you can act on right away.'], ['Maintenance', 'From $80 / month', 'Regular care to keep everything running well.']]
          .map(([title, price, text], i) => ({ title, price, text, sub: price, cta: 'Learn more', kicker: String(i + 1).padStart(2, '0'), image: `scene:${i + 2}` })) });
    case 'portfolio':
      return make({ eyebrow: 'Portfolio', heading: 'Selected work', text: 'A look at some of the projects we are proud of.', cta1: 'See all projects',
        items: [['Harbour Residence', 'Interior'], ['Northlight Studio', 'Branding'], ['Green Valley', 'Landscape'], ['Atlas Platform', 'Digital'], ['Maple House', 'Architecture'], ['Riverside Cafe', 'Hospitality'], ['Orbit Campaign', 'Marketing'], ['Linen & Co.', 'Retail']]
          .map(([title, sub], i) => ({ title, sub, text: 'A short note on the brief, the approach and the result.', image: `scene:${i}` })) });
    case 'testimonials':
      return make({ eyebrow: 'Testimonials', heading: 'What our clients say', text: '',
        items: [['Working with them was effortless. They listened, explained and delivered exactly what we needed.', 'Jordan Ellis', 'Operations Manager'], ['A calm, professional team. We always knew what was happening and what came next.', 'Mina Hassan', 'Founder'], ['The result was better than we imagined, and it arrived on time.', 'Lucas Romero', 'Marketing Lead'],
          ['They treated our project as if it were their own. We will happily work together again.', 'Aisha Rahman', 'Director'], ['Clear communication and genuinely helpful advice at every step.', 'Ben Carter', 'Product Owner'], ['Friendly, careful and quick to respond. Highly recommended.', 'Elena Petrova', 'Customer']]
          .map(([text, title, sub], i) => ({ text, quote: text, title, sub, image: `avatar:${i}` })) });
    case 'videos':
      return make({ eyebrow: 'Videos', heading: 'Watch and learn', text: 'Short films about our work, our people and how we do things.', cta1: 'Watch more',
        items: [['Our story', 'Who we are and why we started.'], ['Behind the scenes', 'A day in the life of the team.'], ['How it works', 'A quick walkthrough from start to finish.'], ['Client stories', 'Real people, real results.'], ['Tips and advice', 'Practical ideas you can use today.'], ['Latest project', 'A close look at our newest work.']]
          .map(([title, text]) => ({ title, text, video: '' })) });
    default:
      return make({ heading: name });
  }
}

module.exports = { defaultContent, avatarFor, mapPicture, resolveToken, kindOf };
