# Veave — AI-Powered UI Generation Platform

Build interfaces with AI. Describe what you want, get a working React application, iterate with an AI agent, and export your code.

## Architecture

```
User Browser → React Frontend (:5173) → Express Backend (:5000) → OpenRouter API
                                              ↓
                                           MongoDB
```

## Quick Start

### Prerequisites

- Node.js 18+
- MongoDB (local or Atlas)
- OpenRouter API key ([openrouter.ai](https://openrouter.ai))

### 1. Clone & Install

```bash
# Backend
cd backend
cp .env.example .env
# Edit .env with your MongoDB URI, JWT secret, and OpenRouter API key
npm install

# Frontend
cd ../frontend
npm install
```

### 2. Configure Environment

Edit `backend/.env`:

```env
PORT=5000
MONGODB_URI=mongodb://localhost:27017/veave
JWT_SECRET=your_secure_random_secret_here
JWT_REFRESH_SECRET=your_secure_random_refresh_secret_here
OPENROUTER_API_KEY=sk-or-v1-your-key-here
OPENROUTER_MODEL=anthropic/claude-sonnet-4
CLIENT_URL=http://localhost:5173
```

### 3. Run

```bash
# Terminal 1 — Backend
cd backend
npm run dev

# Terminal 2 — Frontend
cd frontend
npm run dev
```

Open [http://localhost:5173](http://localhost:5173)

## Browser research agent

Before a new website is planned, an AI agent drives a real Chromium (Playwright) to research the organisation in the request: it searches the web in the browser (no search API), opens and reads official pages, follows links, records facts with their source and an evidence quote, finds and validates real images, and hands the structured result to the existing planning and React generation pipeline. Code: `backend/src/services/ai/research/browser/` and `backend/src/services/ai/workers/browserResearchWorker.js`.

| Variable | Default | Meaning |
|---|---|---|
| `BROWSER_RESEARCH` | `true` | `false` turns the feature off |
| `RESEARCH_BROWSER_HEADED` | `false` | `true` opens a visible browser window (development) |
| `RESEARCH_BROWSER_SLOWMO_MS` | `120` | slow-down in visible mode |
| `RESEARCH_MAX_ITERATIONS` / `_PAGES` / `_SEARCHES` | `28` / `20` / `14` | model turns, pages read, web searches |
| `RESEARCH_MAX_IMAGE_SEARCHES` / `_IMAGE_INSPECTIONS` / `_SELECTED_IMAGES` | `6` / `40` / `14` | image budgets |
| `RESEARCH_PAGE_TIMEOUT_MS` / `RESEARCH_TOTAL_TIMEOUT_MS` | `25000` / `480000` | per page and whole research |
| `RESEARCH_RETRIES` | `1` | retries for transient page failures |
| `RESEARCH_MIN_FACTS` / `RESEARCH_MIN_PAGES` | `8` / `6` | the agent is asked to continue (at most 3 times) if it tries to finish below these |
| `RESEARCH_SEARCH_ENGINES` | `duckduckgo,bing,brave` | engines tried in order (public result pages) |

Safety: every browser request and image download must resolve to a public address (private, loopback, link-local and metadata addresses are refused, redirects included); robots.txt is read before a site page is opened; CAPTCHAs and bot walls are reported and never bypassed.


### Image Research Preview and asset isolation

After the research browser has found and validated the organisation's pictures (its own pages first, then browser image searches per kind of picture), the job pauses on an **Image Research Preview**: a gallery by category (campus and buildings, hospital, laboratories, faculty, events, research, logo, other) where the owner selects or deselects pictures, previews them, opens the source page, removes or replaces one, uploads their own, assigns each to a website section, asks for more pictures or a fresh research, and finally approves. The review, selection, mappings and approval are stored on the job (`GenerationJob.imageResearch`, bytes in `JobImageAsset`), so a reload shows the same review and nothing is researched twice.

| Variable | Default | Meaning |
|---|---|---|
| `IMAGE_APPROVAL` | `manual` | `manual` waits for the owner, `auto` approves the validated pictures at once, `off` skips the review (a request may also send `imageApproval`) |
| `IMAGE_APPROVAL_TIMEOUT_MS` | `900000` | an unanswered review is approved automatically (validated pictures only) after this time |
| `IMAGE_AUTO_MIN_RELEVANCE` | `55` | the relevance an automatically approved picture needs |
| `RESEARCH_DEDICATED_IMAGES` | `true` | the dedicated image discovery pass after the agent's research |
| `RESEARCH_IMAGE_STAGE_MS` / `RESEARCH_IMAGE_STAGE_INSPECTIONS` | `120000` / `36` | its time and inspection budget |

Only the approved pictures (plus a neutral "Image to be added" placeholder) can appear on the site: no stock search runs, and after the code is written every picture reference is checked and anything else (template pictures, remote or invented addresses) is replaced by the placeholder, never by another photograph. A photograph of a person is only placed in a section about people.

Layout validation (desktop, tablet and mobile) now also measures alignment in the rendered DOM: stretched pictures, over-cropped pictures, overlapping blocks (blocking), inconsistent containers, heading edges and section spacing (advisory). See `composition/layoutAlignment.js`.

### Image processing

Every discovered or uploaded picture is processed for the section it is meant for by `backend/src/services/ai/images/processing/` (Sharp): metadata, the target size from the section's layout (`dimensions.js`), the main subject / focal point (`focalPoint.js`: a vision model when configured, otherwise a saliency and skin-tone analysis of the pixels), cover with subject protection, contain, or pad on a matching background (`resize.js`), validation of the output (`quality.js`: dimensions, proportion, distortion, subject kept, transparency, sharpness, enlargement) and responsive WebP sizes with a `srcset` (`responsive.js`). The original bytes are stored untouched; the processed picture is made from them, encoded once per size. The Image Research Preview shows original and processed side by side and lets the owner pick contain/cover/pad, set the focal point, or restore the automatic settings; after the page plan exists each approved picture is processed again for the frame its section really has. `IMAGE_AVIF=true` is reserved for AVIF output.

### Picture pipeline: what is reported, and when a job is "fully successful"

Research and picture work are tracked in six stages (`analysis.stages` of a generation job, `stages` of a template job): `research_completed` (pages really read and findings really recorded, not tool calls), `image_discovery_completed`, `image_selection_completed`, `image_processing_completed`, `asset_validation_completed`, `website_generation_completed`. Each has `ok` and a reason. A job whose pictures are missing, unplaced, undecodable, unresolved or replaced by an unapproved placeholder finishes with the reason in its status line (`result.assetWarnings`), never with "completed successfully".

- A picture that cannot be found is **missing** (named, with the reason), never a placeholder counted as a picture. Placeholders appear only where the owner ticked "use a placeholder" in the Image Research Preview (or `TEMPLATE_PLACEHOLDERS=true` in Template Studio).
- For a real organisation Template Studio does not fall back to stock photographs or generated pictures (`TEMPLATE_STOCK_FOR_ORGS`, `TEMPLATE_AI_IMAGES_FOR_ORGS` restore that).
- If the research agent stops early, `siteExplorer` finds the official website through searches, follows its menu and records verified findings (`RESEARCH_EXPLORER=false` turns it off, `RESEARCH_EXPLORE_PAGES` bounds it).
- Template pages are checked for picture paths that point at nothing; such a page is sent back to be fixed.
- Structured log lines: `[RESEARCH]`, `[IMAGE_DISCOVERY]`, `[IMAGE_VALIDATION]`, `[IMAGE_SELECTION]`, `[IMAGE_PROCESSING]`, `[ASSET_STORAGE]`, `[IMAGE_PLACEMENT]`, `[STAGE]`.

## Features

- **AI UI Generation** — Describe a UI in natural language and get working React code
- **Generation Validation & Self-Repair** — Install, build, execute, browser-test, and repair candidate revisions before saving them
- **Live Preview** — See your generated application rendered in real-time
- **AI Agent** — Iteratively modify your UI through conversational AI
- **Code Editor** — Monaco-powered editor with syntax highlighting
- **File Explorer** — Browse and manage generated files
- **Version History** — Snapshot and restore previous versions
- **Export** — Download a complete, runnable React + Vite project
- **Auth** — Secure user accounts with JWT authentication

### Generation validation and recovery

Website prompt jobs now keep candidate files separate from the saved project until this gate passes:

```text
Generate -> static validation -> install/verify dependencies -> type check
  -> real npm run build -> production preview startup -> Chromium desktop/mobile
  -> route/control smoke tests -> verified artifact -> save/complete
                         |
                  diagnostics + history
                         |
                 focused repair (max 2)
                         |
                 repeat the whole gate
```

The direct generation, modification, screenshot and agent file-action endpoints use the same gate. Failed candidates do not replace the previous working project. Jobs retain stage, attempt history, diagnostics, changed paths and coverage in `validation`; status is `blocked` when execution infrastructure or an external integration is unavailable, not `completed`. Cancellation terminates active worker containers. Export preserves the tested manifest and lockfile.

**Runner setup (required):** install/start Docker with Linux containers, then run `npm run runner:build` from `backend`. The backend uses image `veave-validator:1` by default (`VEAVE_RUNNER_IMAGE` overrides it). No generated scripts run on the backend host. The install container has no credentials, disallows non-registry dependency specs and disables dependency lifecycle scripts. Its internal network can reach only a registry-only CONNECT proxy for downloads. A separate network-disabled container runs the real build, preview server and Chromium, with CPU/memory/PID/file-size/time limits, a non-root user, no capabilities, a read-only root filesystem and a seccomp profile (`backend/runner/seccomp.json`). `package.json` scripts that run at install, `pre*`/`post*` hooks around build, and commands that download anything are refused. The registry proxy resolves `registry.npmjs.org` itself and refuses any non-public address. Leftover `veave-validation-*` containers, volumes and networks are swept automatically. Use a dedicated runner host and additional infrastructure-level resource/egress policies for production multi-tenant deployments. When dependency declarations change, npm updates the lockfile in isolation before `npm ci`; unchanged projects reuse their tested lockfile.

**Preview hosting:** verified build artifacts are served on a separate hostname and expire after seven days. Locally this is `http://{token}.localhost:5000` (or backend `PORT`). Production requires `VEAVE_PREVIEW_ORIGIN=https://{token}.preview.example.com`, wildcard DNS/TLS and proxy routing to the backend. Never use the studio's own origin. The preview host only serves artifacts and does not expose backend APIs. The studio verifies the source hash before choosing this built preview. Manual edits and old projects remain explicitly labeled unverified until validated again; the visual design editor retains its legacy editable renderer.

**Scope:** the runner supports single-package React/Vite-style projects with real `build`/`preview` npm scripts and `dist/index.html`. Chromium checks uncaught errors, console errors, missing assets/failed requests, visible content, discovered routes, and up to 12 controls per viewport. This is bounded smoke coverage, not a guarantee of all business behavior. Add `veave.validation.json` selector/action/assertion scenarios for critical ordered workflows; repairs cannot weaken existing scenarios. See [runner documentation](backend/runner/README.md).

External API calls and remote assets are blocked during browser validation and reported as unmet integration requirements, not silently mocked or removed. Use bundled assets/system fonts and explicitly configured local API fixtures. Live provider credentials and a supported provider model are required for AI generation/repair. The pipeline never labels missing Docker, Chromium, dependencies or API infrastructure as success.

**Tests:** from `backend`, run `npx playwright install chromium` once, then `npm test`. `npm run test:runner` exercises a real container build, click-only crash, repair and rebuild using deterministic fixtures; it requires Docker and the built runner image and fails explicitly when unavailable. From `frontend`, run `npm run validate`.

## Tech Stack

| Layer      | Technology                                    |
|------------|-----------------------------------------------|
| Frontend   | React 18, Vite, Tailwind CSS, Zustand, Monaco |
| Backend    | Express.js, Mongoose, JWT                     |
| Database   | MongoDB                                       |
| AI         | OpenRouter (Claude, GPT, etc.)                |
| Preview    | Validated Vite artifacts on isolated hosts; legacy editable iframe for unverified files |

## API Endpoints

| Method | Endpoint                              | Description              |
|--------|---------------------------------------|--------------------------|
| POST   | `/api/auth/register`                  | Register user            |
| POST   | `/api/auth/login`                     | Login                    |
| POST   | `/api/auth/logout`                    | Logout                   |
| GET    | `/api/auth/profile`                   | Get user profile         |
| GET    | `/api/projects`                       | List projects            |
| POST   | `/api/projects`                       | Create project           |
| GET    | `/api/projects/:id`                   | Get project              |
| PATCH  | `/api/projects/:id`                   | Update project           |
| DELETE | `/api/projects/:id`                   | Delete project           |
| GET    | `/api/projects/:id/files`             | Get project files        |
| PATCH  | `/api/projects/:id/files`             | Update project file      |
| GET    | `/api/projects/:id/export`            | Export project as ZIP     |
| POST   | `/api/agent/:projectId`               | Send message to AI agent |
| GET    | `/api/history/projects/:id/history`   | Get version history      |
| POST   | `/api/history/projects/:id/restore/:v`| Restore version          |
| GET    | `/api/usage`                          | Get AI usage             |
| GET    | `/api/usage/summary`                  | Get usage summary        |

## Project Structure

```
veave/
├── backend/
│   ├── src/
│   │   ├── config/          # DB & CORS config
│   │   ├── controllers/     # Route handlers
│   │   ├── middleware/       # Auth, validation, rate limiting
│   │   ├── models/          # Mongoose schemas
│   │   ├── routes/          # Express routes
│   │   ├── services/        # Business logic
│   │   │   ├── ai/          # OpenRouter, prompts, context
│   │   │   ├── agent/       # Agent orchestrator
│   │   │   └── project/     # Project & file management
│   │   ├── utils/           # Helpers, errors, logger
│   │   ├── app.js           # Express app setup
│   │   └── server.js        # Entry point
│   ├── .env.example
│   └── package.json
├── frontend/
│   ├── src/
│   │   ├── components/      # Reusable UI components
│   │   ├── features/        # Feature modules
│   │   │   ├── agent/       # AI chat panel
│   │   │   ├── editor/      # Code editor, file explorer
│   │   │   ├── preview/     # Live preview frame
│   │   │   ├── projects/    # Project cards, grid
│   │   │   └── authentication/
│   │   ├── hooks/           # Custom hooks
│   │   ├── layouts/         # App, Auth, Editor layouts
│   │   ├── pages/           # Page components
│   │   ├── services/        # API services
│   │   ├── store/           # Zustand stores
│   │   └── utils/           # Helpers, constants
│   ├── package.json
│   └── vite.config.js
└── README.md
```

## License

MIT
